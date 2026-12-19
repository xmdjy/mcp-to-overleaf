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
  docker?: boolean;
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

export function parseSyncTeX(gzip: Buffer, locate: SourceLocation): number[] {
  const index = inflateIndex(gzip);
  return index ? lookupIndex(index, locate) : [];
}

// SyncTeX maps source tags to inputs and encloses each sheet in {n ... }n.
// Match full path components so that unrelated files sharing a basename
// never silently direct the reader to a page in the other chapter.
function lookupIndex(index: Buffer, locate: SourceLocation): number[] {
  const file = validateProjectRelativePath(locate.file);
  const text = index.toString("utf8");
  const tags = new Set<string>();
  let matchedPath: string | undefined;
  for (const [, tag, raw] of text.matchAll(/^Input:(\d+):(.+)$/gm)) {
    const path = posix.normalize(raw.replaceAll("\\", "/"));
    if (path !== file && !(posix.isAbsolute(path) || /^[A-Za-z]:\//.test(path))) continue;
    if (path !== file && !path.endsWith("/" + file)) continue;
    if (matchedPath && matchedPath !== path) return [];
    matchedPath = path;
    tags.add(tag);
  }
  if (!tags.size) return [];

  const pages = new Set<number>();
  let page = 0;
  for (const [, sheet, end, tag, line] of text.matchAll(/^(\{\d+)|^(\})|^[[(hvxkg$!r](\d+),(\d+)[,:]/gm)) {
    if (sheet) page = Number(sheet.slice(1));
    else if (end) page = 0;
    else if (positive(page) && tags.has(tag) && Number(line) === locate.line) pages.add(page);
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
    let index = gzip ? inflateIndex(gzip) : await read("output.synctex");
    if (index && options.docker) {
      // Rewrite only Input records in the disposable CLI copy, never the
      // retained index. Use the same logical paths for the JS fallback.
      const logical = index.toString("utf8").replace(/^(Input:\d+:)\/src\/(.+)$/gm,
        (_, tag, path) => tag + posix.normalize(path));
      index = Buffer.from(logical);
    }
    checkCancellation(signal);
    if (tools?.synctex && index?.subarray(0, 16).toString().startsWith("SyncTeX Version:")) {
      // Give the CLI only the already-bounded plain index. It may otherwise
      // select (or remove) a sibling .gz file independently of our checks.
      const temp = await mkdtemp(join(cwd, "synctex-"));
      try {
        const copy = join(temp, "output.pdf");
        await copyFile(pdfPath, copy, constants.COPYFILE_FICLONE);
        await writeFile(join(temp, "output.synctex"), index, { mode: 0o600, flag: "wx" });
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
      const hits = result(lookupIndex(index, locate), gzip ? "synctex.gz" : "synctex");
      if (hits.pages.length) return hits;
    }
  }
  return result(pages, pages.length ? "explicit" : "pdf_path");
}

