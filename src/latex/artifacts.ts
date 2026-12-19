import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAX_LOG_BYTES, MAX_LOG_SLICE_BYTES, MAX_RENDER_BYTES } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { ensurePrivateHome } from "../overleaf/profiles.js";
import { readRegularFile, workspaceFile } from "../overleaf/snapshot.js";
import type { BuildRecord, SourceSnapshot } from "../overleaf/types.js";
import { inspectImageArgs, runContainer } from "./docker.js";
import { compilerEnv, runProcess } from "../utils/process-runner.js";
import { redact } from "../utils/redact.js";
import { resolvePages, type PageOptions } from "./synctex.js";

type BuildDirectory = Pick<BuildRecord, "buildId" | "buildDir">;

export async function createBuildDirectory(homeDir: string): Promise<BuildDirectory> {
  ensurePrivateHome(homeDir);
  ensurePrivateHome(join(homeDir, "builds"));
  const buildId = randomUUID();
  const buildDir = join(homeDir, "builds", buildId);
  await mkdir(buildDir, { mode: 0o700 });
  return { buildId, buildDir };
}

// A retained SQLite path is metadata, never authority to read or remove an
// arbitrary directory. Reconstruct the expected path and refuse symlinks.
function verifiedDirectory(homeDir: string, { buildId, buildDir }: BuildDirectory): string {
  const root = join(homeDir, "builds");
  const dir = join(root, buildId);
  if (
    !/^[a-f0-9-]{36}$/.test(buildId) ||
    buildDir !== dir ||
    !lstatSync(homeDir, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw new OverleafMcpError("INVALID_PATH", "Invalid build directory.");
  }
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new OverleafMcpError("ARTIFACT_EXPIRED", "This build is no longer available.");
  }
  return dir;
}

export async function pruneBuilds(homeDir: string, records: BuildDirectory[]) {
  for (const build of records) {
    try {
      await rm(verifiedDirectory(homeDir, build), { recursive: true, force: true });
    } catch {
      // A missing, redirected or busy older build must not invalidate a new one.
    }
  }
}

export function isBuildStale(build: BuildRecord, workspace?: SourceSnapshot): boolean {
  const { sourceVerification } = JSON.parse(build.summaryJson);
  if (sourceVerification === "changed" || sourceVerification === "unverified") return true;
  // Without a current source snapshot fail closed, disclosing the missing comparison.
  return !workspace || workspace.snapshotId !== build.snapshotId;
}

export async function writeSummary(buildDir: string, summary: object) {
  const contents = JSON.stringify(summary);
  if (Buffer.byteLength(contents) > MAX_LOG_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Build report exceeds the size limit.");
  }
  await writeFile(join(buildDir, "summary.json"), contents, { mode: 0o600, flag: "wx" });
}

export function outputPdf(buildDir: string): string | undefined {
  const pdf = workspaceFile(buildDir, "output.pdf");
  return lstatSync(pdf, { throwIfNoEntry: false })?.size ? pdf : undefined;
}

interface ArtifactOptions extends Omit<PageOptions, "remoteContext" | "pdfPath" | "syncTeXPrefix"> {
  homeDir: string;
  build: BuildRecord;
  workspace?: SourceSnapshot;
  kind: "summary" | "log" | "pdf" | "pages";
  dockerImage?: string;
  dpi?: number;
  logOffset?: number;
  logLimit?: number;
}

interface Image {
  type: "image";
  mimeType: "image/png";
  data: string;
}

function invalidArgs(): never {
  throw new OverleafMcpError("INVALID_ARGS", "Invalid artifact limits.");
}

async function render(
  options: ArtifactOptions,
  pdf: string,
  pages: number[],
): Promise<Image[]> {
  const { tools, dpi = 144, signal } = options;
  if (!Number.isSafeInteger(dpi) || dpi < 1 || dpi > 600) invalidArgs();
  const tool = tools?.pdftoppm ? "pdftoppm" : tools?.mutool ? "mutool" : undefined;
  const image = !tool && tools?.docker && options.build.target === "docker" &&
    options.dockerImage === JSON.parse(options.build.summaryJson).dockerImage ? options.dockerImage : undefined;
  if ((!tool && !image) || !pages.length) return [];
  const execute = options.runProcess ?? runProcess;

  // Bound the raster itself before applying the aggregate encoded PNG cap.
  // Poppler's -scale-to overrides DPI, so translate DPI using an A4 long edge.
  // MuPDF treats -w and -h as ceilings when -r is present.
  const maxEdge = 4096;
  const longEdge = Math.min(maxEdge, Math.ceil(dpi * 297 / 25.4));
  const dir = await mkdtemp(join(options.build.buildDir, "render-"));
  const images: Image[] = [];
  let remaining = MAX_RENDER_BYTES;
  let encodedBytes = 0;
  try {
    if (image) {
      const probe = await execute("docker", inspectImageArgs(image), {
        env: compilerEnv(), signal, timeoutMs: 5000, maxOutputBytes: 65536,
      });
      if (probe.code !== 0) return [];
    }
    for (const number of pages) {
      const page = String(number);
      const prefix = join(dir, "page-" + page);
      const file = prefix + ".png";
      const limits = { cwd: dir, signal, timeoutMs: 30000, maxOutputBytes: 65536 };
      const poppler = ["-f", page, "-l", page, "-singlefile", "-png", "-scale-to", String(longEdge)];
      const result = image
        ? await runContainer(execute, image, { pdf }, dir, ["pdftoppm", ...poppler, "/input.pdf", "/out/page-" + page], limits)
        : await execute(tool!, tool === "pdftoppm"
          ? [...poppler, pdf, prefix]
          : ["draw", "-F", "png", "-r", String(dpi), "-w", String(maxEdge), "-h", String(maxEdge), "-o", file, pdf, page],
          { ...limits, env: compilerEnv() });
      if (result.code !== 0) return [];
      const bytes = await readRegularFile(file, remaining);
      if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return [];
      remaining -= bytes.length;
      // Even an in-budget PNG can overflow the SDK's stdio buffer once encoded.
      encodedBytes += 4 * Math.ceil(bytes.length / 3);
      if (encodedBytes > MAX_RENDER_BYTES) return [];
      images.push({ type: "image", mimeType: "image/png", data: bytes.toString("base64") });
    }
    return images;
  } catch (error) {
    if (error instanceof OverleafMcpError && (error.code === "CAPABILITY_UNAVAILABLE" || error.code === "TIMEOUT")) return [];
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function readArtifact(options: ArtifactOptions): Promise<{ data: Record<string, unknown>; images: Image[] }> {
  const { homeDir, build, workspace, kind, logOffset = 0, logLimit = MAX_LOG_SLICE_BYTES } = options;
  if (build.expiresAt <= Date.now()) throw new OverleafMcpError("ARTIFACT_EXPIRED", "This build has expired.");
  const dir = verifiedDirectory(homeDir, build);
  const info = {
    kind,
    buildId: build.buildId,
    snapshotId: build.snapshotId,
    status: build.status,
    target: build.target,
    sourceVerification: JSON.parse(build.summaryJson).sourceVerification,
    stalenessBasis: workspace ? "workspace" : "build_only",
    stale: isBuildStale(build, workspace),
  };
  const result = (details: object, images: Image[] = []) => ({ data: { ...details, ...info }, images });

  if (kind === "summary") {
    const bytes = await readRegularFile(workspaceFile(dir, "summary.json"), MAX_LOG_BYTES);
    return result(JSON.parse(bytes.toString("utf8")));
  }
  if (kind === "log") {
    if (!Number.isSafeInteger(logOffset) || logOffset < 0 || !Number.isSafeInteger(logLimit) || logLimit < 1) invalidArgs();
    const path = workspaceFile(dir, "output.log");
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "This build has no output.log.");
    }
    // Offsets refer to the sanitized UTF-8 stream. An arbitrary offset can
    // otherwise start inside a credential, beyond its identifying header.
    const raw = await readRegularFile(path, MAX_LOG_BYTES);
    const bytes = Buffer.from(redact(raw.toString("utf8")).replaceAll("\ufffd", "?"));
    let nextOffset = Math.min(bytes.length, logOffset + Math.min(MAX_LOG_SLICE_BYTES, logLimit));
    // Keep offsets byte-based but leave incomplete characters for the next slice.
    while (nextOffset > logOffset && (bytes[nextOffset] & 0xc0) === 0x80) nextOffset--;
    if (nextOffset === logOffset && nextOffset < bytes.length) {
      throw new OverleafMcpError("INVALID_ARGS", "Increase logLimit to fit a UTF-8 character.");
    }
    const log = bytes.toString("utf8", logOffset, nextOffset).replaceAll("\ufffd", "?");
    return result({ log, logOffset, nextOffset, totalBytes: bytes.length, truncated: nextOffset < bytes.length });
  }

  const pdfPath = outputPdf(dir);
  if (!pdfPath) throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "This build has no output.pdf.");
  if (kind === "pdf") return result({ pdfPath });
  const remoteContext = build.remoteContextJson && JSON.parse(build.remoteContextJson);
  const lookup = await resolvePages({
    ...options, pdfPath, remoteContext,
    syncTeXPrefix: JSON.parse(build.summaryJson).syncTeXPrefix,
  });
  const images = await render(options, pdfPath, lookup.pages);
  return result({ pdfPath, ...lookup, ...(images.length ? {} : { renderFallback: "pdf_path" }) }, images);
}
