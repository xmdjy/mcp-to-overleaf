import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { MAX_ASSET_BYTES, MAX_LOG_BYTES, MAX_ZIP_ENTRIES } from "../../config.js";
import type { RawBuildResult } from "../../latex/compiler.js";
import type { SourceLocation } from "../../latex/synctex.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { canonicalIdentity } from "../../overleaf/project-resolver.js";
import { workspaceFile } from "../../overleaf/snapshot.js";
import type { RemoteBuildContext, StoredCredential } from "../../overleaf/types.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "../../utils/path-guard.js";
import { sessionHeaders, verifyWebSession } from "./session.js";
import type { WebTransport, WebResponse } from "./transport.js";

export interface RemoteCompileOptions {
  buildDir: string;
  root: string;
  rootDocId?: string;
  engine: string;
  signal?: AbortSignal;
}

const identifier = z.string().regex(/^[\w.-]{1,256}$/);
const output = z.object({
  path: z.string(),
  type: z.string().optional(),
  url: z.string().optional(),
  build: identifier.optional(),
});
const compileResponse = z.object({
  status: z.string(),
  buildId: identifier.nullish(),
  clsiServerId: identifier.nullish(),
  outputFiles: z.array(output).max(MAX_ZIP_ENTRIES).nullish(),
  compilerVersion: z.string().optional(),
  compilerOutput: z.string().optional(),
});

function invalid(): never {
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unexpected remote compiler response.");
}

function timeout(): never {
  throw new OverleafMcpError("COMPILE_TIMEOUT", "Overleaf stopped compilation at its time limit.", {
    nextAction: "Reduce compilation time or check the project's compile time allowance.",
  });
}

function parse(response: WebResponse): unknown {
  try {
    return JSON.parse(response.body.toString());
  } catch {
    invalid();
  }
}

// Only use build-scoped paths for this project. Never store download URLs,
// follow user-supplied endpoints, or fall back to a project's latest PDF.
function outputPath(
  origin: string, projectId: string, build: string, clsi: string, file: z.infer<typeof output>,
): string {
  const escaped = file.path.split("/").map(encodeURIComponent).join("/");
  const fallback = `/project/${projectId}/build/${build}/output/${escaped}`;
  const url = URL.parse(file.url ?? fallback, origin);
  if (!url || url.origin !== origin || url.username || url.password) {
    throw new OverleafMcpError("POLICY_DENIED", "External compiler output location rejected.");
  }
  const route = /^\/project\/([\w-]+)(?:\/user\/[\w-]+)?\/build\/([\w.-]+)\/output\/(.+)$/.exec(url.pathname);
  if (!route || route[1] !== projectId || route[2] !== build) invalid();
  try {
    if (decodeURIComponent(route[3]) !== file.path) invalid();
  } catch {
    invalid();
  }
  if (clsi) url.searchParams.set("clsiserverid", clsi);
  return url.pathname + url.search;
}

async function downloadOutputs(
  transport: WebTransport, credential: StoredCredential, options: RemoteCompileOptions,
  context: RemoteBuildContext, files: z.infer<typeof output>[],
) {
  const { projectId, remoteBuildId, clsiServerId } = context;
  let blgBytes = MAX_LOG_BYTES;
  let blgIndex = 0;
  for (const file of files) {
    const blg = file.path.endsWith(".blg");
    if (!blg && !["output.pdf", "output.log", "output.aux", "output.synctex.gz"].includes(file.path)) continue;
    const name = blg && file.path !== "output.blg" ? `bib-${++blgIndex}.blg` : file.path;
    const maxBytes = blg ? blgBytes : name === "output.pdf" ? MAX_ASSET_BYTES : MAX_LOG_BYTES;
    if (!maxBytes) throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Bibliography logs exceeded the byte limit.");
    const response = await transport.request({
      origin: credential.origin, headers: sessionHeaders(credential), method: "GET",
      path: outputPath(credential.origin, projectId, remoteBuildId, clsiServerId, file),
      maxBytes, signal: options.signal, rejectRedirects: true,
    });
    if (response.status !== 200) invalid();
    if (response.body.length > maxBytes) throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Compile output exceeded the byte limit.");
    if (name === "output.pdf" && response.body.toString("ascii", 0, 5) !== "%PDF-") invalid();
    if (blg) blgBytes -= response.body.length;
    await writeFile(workspaceFile(options.buildDir, name), response.body, { flag: "wx", mode: 0o600 });
  }
}

export async function compileRemote(
  transport: WebTransport,
  credential: StoredCredential,
  projectId: string,
  options: RemoteCompileOptions,
): Promise<RawBuildResult> {
  const { origin } = canonicalIdentity({ origin: credential.origin, projectId });
  const { signal, root, rootDocId, engine } = options;
  const { csrfToken } = await verifyWebSession(transport, credential, signal);
  const editorId = randomUUID();
  const response = await transport.request({
    origin, method: "POST", path: `/project/${projectId}/compile`, signal,
    headers: { ...sessionHeaders(credential), "Content-Type": "application/json", "X-CSRF-Token": csrfToken, Origin: origin },
    body: JSON.stringify({
      editorId, rootResourcePath: validateProjectRelativePath(root), rootDoc_id: rootDocId,
      compiler: engine === "auto" ? undefined : engine, check: "silent", stopOnFirstError: false,
    }),
  }).catch(error => {
    if (error instanceof OverleafMcpError && (error.code === "TIMEOUT" || error.details?.status === 504)) timeout();
    throw error;
  });
  if ([408, 504].includes(response.status)) timeout();
  if (response.status === 429) throw new OverleafMcpError("RATE_LIMITED", "Overleaf compile rate limit reached.");
  if ([400, 422].includes(response.status)) throw new OverleafMcpError("INVALID_ARGS", "Overleaf rejected the compile settings.");
  if (response.status !== 200) invalid();
  const result = compileResponse.safeParse(parse(response));
  if (!result.success) invalid();
  const { status, outputFiles, clsiServerId, compilerVersion, compilerOutput } = result.data;
  if (status === "timeout" || status === "timed-out") timeout();
  if (["too-recently-compiled", "autocompile-backoff", "rate-limited"].includes(status)) {
    throw new OverleafMcpError("RATE_LIMITED", "Overleaf compile rate limit reached.");
  }
  if (status === "validation-problems" || status === "validation-error") {
    throw new OverleafMcpError("INVALID_ARGS", "Overleaf rejected the project or compile settings.");
  }
  if (status !== "success" && status !== "error" && status !== "failure") invalid();
  const files = outputFiles ?? [];
  const remoteBuildId = result.data.buildId ?? files.find(file => file.build)?.build;
  const raw: RawBuildResult = { status: status === "success" ? "success" : "error", compilerVersion, compilerOutput };
  if (!remoteBuildId && !files.length && raw.status === "error") return raw;
  if (!remoteBuildId || files.some(file => file.build && file.build !== remoteBuildId)) invalid();
  assertNoCaseCollisions(files.map(file => file.path));
  const context: RemoteBuildContext = {
    projectId, editorId, remoteBuildId, clsiServerId: clsiServerId ?? "",
    outputManifest: files.map(({ path, type }) => ({ path, type })),
  };
  await downloadOutputs(transport, credential, options, context, files);
  return { ...raw, remoteContext: context };
}

const syncResponse = z.object({ pdf: z.array(z.object({ page: z.number().int().positive() })) });

export async function syncCode(
  transport: WebTransport,
  credential: StoredCredential,
  context: RemoteBuildContext,
  locate: SourceLocation,
  signal?: AbortSignal,
): Promise<number[]> {
  const { projectId, remoteBuildId, editorId, clsiServerId } = context;
  const { origin } = canonicalIdentity({ origin: credential.origin, projectId });
  const params = new URLSearchParams({
    file: validateProjectRelativePath(locate.file), line: String(locate.line), column: String(locate.column ?? 0),
    editorId, buildId: remoteBuildId,
  });
  if (clsiServerId) params.set("clsiserverid", clsiServerId);
  const response = await transport.request({
    origin, path: `/project/${projectId}/sync/code?${params}`, method: "GET", headers: sessionHeaders(credential),
    signal, rejectRedirects: true,
  });
  if (response.status === 404) return [];
  if (response.status !== 200) invalid();
  const data = syncResponse.safeParse(parse(response));
  if (!data.success) invalid();
  return [...new Set(data.data.pdf.map(hit => hit.page))];
}
