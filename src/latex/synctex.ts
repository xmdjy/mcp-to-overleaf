import { constants } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { MAX_ASSET_BYTES, MAX_RENDER_PAGES } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { readRegularFile } from "../overleaf/snapshot.js";
import type { LocalTool, RemoteBuildContext } from "../overleaf/types.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { compilerEnv, runProcess } from "../utils/process-runner.js";

export interface SourceLocation {
  file: string;
  line: number;
  column?: number;
}

export interface PageOptions {
  pdfPath: string;
  syncTeXPrefix?: string;
  locate?: SourceLocation;
  pages?: number[];
  maxPages?: number;
  signal?: AbortSignal;
  tools?: Partial<Record<LocalTool, boolean>>;
  runProcess?: typeof runProcess;
  remoteContext?: RemoteBuildContext;
  remote?: (context: RemoteBuildContext, locate: SourceLocation, signal?: AbortSignal) => Promise<number[]>;
}

function positive(n: number) {
  return Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff;
}

function inflateIndex(gzip: Buffer): Buffer | undefined {
  if (gzip.length > MAX_ASSET_BYTES) return;
  try {
    return gunzipSync(gzip, { maxOutputLength: MAX_ASSET_BYTES });
  } catch {
    return undefined;
  }
}

export function parseSyncTeX(gzip: Buffer, locate: SourceLocation, syncTeXPrefix?: string): number[] {
  const text = inflateIndex(gzip)?.toString("utf8");
  if (!text) return [];
  return lookupIndex(text, matchingTags(text, validateProjectRelativePath(locate.file), syncTeXPrefix), locate.line);
}

// Only remove a known staging root. An arbitrary absolute suffix, even a
// unique one, cannot establish which logical project file was compiled.
function matchingTags(text: string, file: string, syncTeXPrefix?: string) {
  const prefixes = ["/compile/", "/src/"];
  if (syncTeXPrefix) prefixes.unshift(posix.normalize(syncTeXPrefix.replaceAll("\\", "/") + "/"));
  const tags = new Set<string>();
  const seen = new Set<string>();
  for (const [, tag, raw] of text.matchAll(/^Input:(\d+):(.+)$/gm)) {
    // A duplicate tag makes both the page coordinates and the CLI rewrite ambiguous.
    if (seen.has(tag)) return new Set<string>();
    seen.add(tag);
    const path = posix.normalize(raw.replaceAll("\\", "/"));
    const prefix = prefixes.find(root => path.startsWith(root));
    if ((prefix ? path.slice(prefix.length) : path) === file) tags.add(tag);
  }
  return tags;
}

// SyncTeX maps source tags to inputs and encloses each sheet in {n ... }n.
function lookupIndex(text: string, tags: Set<string>, targetLine: number): number[] {
  if (!tags.size) return [];
  const pages = new Set<number>();
  let page = 0;
  for (const [, sheet, end, tag, line] of text.matchAll(/^(\{\d+)|^(\})|^[[(hvxkg$!r](\d+),(\d+)[,:]/gm)) {
    if (sheet) page = Number(sheet.slice(1));
    else if (end) page = 0;
    else if (positive(page) && tags.has(tag) && Number(line) === targetLine) pages.add(page);
  }
  return [...pages];
}

function checkCancellation(signal?: AbortSignal, cause?: unknown) {
  if (signal?.aborted || (cause instanceof OverleafMcpError && cause.code === "CANCELLED")) {
    throw new OverleafMcpError("CANCELLED", "Page lookup cancelled.");
  }
}

export async function resolvePages(options: PageOptions) {
  const { pdfPath, signal, maxPages = MAX_RENDER_PAGES, tools, remote, remoteContext, pages = [] } = options;
  checkCancellation(signal);
  if (!positive(maxPages) || maxPages > MAX_RENDER_PAGES || pages.some(page => !positive(page))) {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid page request.");
  }
  function result(hits: number[], pageSource: string) {
    return { pages: [...new Set(hits.filter(positive))].slice(0, maxPages), pageSource };
  }

  if (options.locate) {
    const { line, column = 0 } = options.locate;
    if (!positive(line) || !Number.isSafeInteger(column) || column < 0) {
      throw new OverleafMcpError("INVALID_ARGS", "Invalid source location.");
    }
    const file = validateProjectRelativePath(options.locate.file);
    const locate = { file, line, column };
    if (remote && remoteContext) {
      try {
        const hits = result(await remote(remoteContext, locate, signal), "remote");
        checkCancellation(signal);
        if (hits.pages.length) return hits;
      } catch (error) {
        checkCancellation(signal, error);
      }
    }
    const cwd = dirname(pdfPath);
    const read = (name: string) => readRegularFile(join(cwd, name), MAX_ASSET_BYTES).catch(() => undefined);
    const gzip = await read("output.synctex.gz");
    const index = (gzip ? inflateIndex(gzip) : await read("output.synctex"))?.toString("utf8");
    checkCancellation(signal);
    const tags = matchingTags(index ?? "", file, options.syncTeXPrefix ?? join(cwd, "src"));
    if (tools?.synctex && tags.size && index?.startsWith("SyncTeX Version:")) {
      // Give the CLI only the already-bounded plain index. It may otherwise
      // select (or remove) a sibling .gz file independently of our checks.
      const temp = await mkdtemp(join(cwd, "synctex-"));
      try {
        const copy = join(temp, "output.pdf");
        await copyFile(pdfPath, copy, constants.COPYFILE_FICLONE);
        // Prevent the CLI's own suffix matching from finding a different
        // chapter. Keep all tags and coordinates in this disposable copy.
        const logical = index.replace(/^Input:(\d+):.+$/gm, (_, tag) =>
          "Input:" + tag + ":" + (tags.has(tag) ? file : "."));
        await writeFile(join(temp, "output.synctex"), logical, { mode: 0o600, flag: "wx" });
        const args = ["view", "-i", [line, column, file].join(":"), "-o", copy];
        const output = await (options.runProcess ?? runProcess)("synctex", args, {
          cwd: temp, env: compilerEnv(),
          signal,
          timeoutMs: 10000,
          maxOutputBytes: 65536,
        });
        checkCancellation(signal);
        const hits = result([...output.stdout.matchAll(/^Page:\s*(\d+)/gm)].map(m => Number(m[1])), "synctex");
        if (output.code === 0 && hits.pages.length) return hits;
      } catch (error) {
        checkCancellation(signal, error);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
    if (index) {
      const hits = result(lookupIndex(index, tags, line), gzip ? "synctex.gz" : "synctex");
      if (hits.pages.length) return hits;
    }
  }
  return result(pages, pages.length ? "explicit" : "pdf_path");
}
