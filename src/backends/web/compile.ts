import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { z } from "zod";
import { MAX_ASSET_BYTES, MAX_LOG_BYTES, MAX_ZIP_ENTRIES } from "../../config.js";
import { CompileErrorWithOutputs, type RawBuildResult } from "../../latex/compiler.js";
import type { SourceLocation } from "../../latex/synctex.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { canonicalIdentity, projectKey } from "../../overleaf/project-resolver.js";
import { workspaceFile } from "../../overleaf/snapshot.js";
import type { RemoteBuildContext, StoredCredential } from "../../overleaf/types.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "../../utils/path-guard.js";
import { RealtimeConnection } from "./realtime/connection.js";
import { sessionHeaders, verifyWebSession } from "./session.js";
import type { WebSnapshot } from "./snapshot.js";
import type { WebTransport, WebResponse } from "./transport.js";

export interface RemoteCompileOptions {
  buildDir: string;
  root: string;
  rootDocId?: string;
  engine: string;
  verifiedProject?: Pick<WebSnapshot, "projectKey" | "compiler">;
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

function timeout(status?: string) {
  return new OverleafMcpError("COMPILE_TIMEOUT", "Overleaf stopped compilation at its time limit.", {
    details: status ? { status } : undefined,
    nextAction: "Reduce compilation time or check the project's compile time allowance.",
  });
}

function compileFailure(status: string) {
  const details = { status };
  switch (status) {
    case "success":
    case "error":
    case "failure":
      return;
    case "timedout":
    case "timeout":
    case "timed-out":
      return timeout(status);
    case "compile-in-progress":
      return new OverleafMcpError("PROJECT_BUSY", "Another compilation is running for this project.", {
        retryable: true, details,
      });
    case "project-too-large":
      return new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "The project exceeds Overleaf's compilation size limit.", { details });
    case "unavailable":
      return new OverleafMcpError("NETWORK_ERROR", "The Overleaf compilation service is unavailable.", { details, retryable: true });
    case "terminated":
      return new OverleafMcpError("NETWORK_ERROR", "The Overleaf compilation service terminated the build.", { details });
    case "too-recently-compiled":
    case "autocompile-backoff":
    case "rate-limited":
      return new OverleafMcpError("RATE_LIMITED", "Overleaf compile rate limit reached.", { details });
    case "validation-problems":
    case "validation-error":
      return new OverleafMcpError("INVALID_ARGS", "Overleaf rejected the project or compile settings.", { details });
    default:
      invalid();
  }
}

async function projectCompiler(
  transport: WebTransport, credential: StoredCredential, projectId: string, options: RemoteCompileOptions,
) {
  // MCP already verified this project for source parity. Direct Web clients
  // without that snapshot must check the project setting before the POST.
  if (options.verifiedProject) {
    if (options.verifiedProject.projectKey !== projectKey({ origin: credential.origin, projectId })) invalid();
    return options.verifiedProject.compiler;
  }
  const connection = await RealtimeConnection.connect(transport, credential, projectId,
    options.signal ?? AbortSignal.timeout(180_000));
  try {
    return (await connection.joinProject()).compiler;
  } finally {
    connection.close();
  }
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
  context: RemoteBuildContext, files: z.infer<typeof output>[], partial: boolean,
) {
  const { projectId, remoteBuildId, clsiServerId } = context;
  const saved = new Set<string>();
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
    // An interrupted build can advertise a file it never finished writing.
    if (partial && (response.status === 404 || response.status === 410)) continue;
    if (response.status !== 200) invalid();
    if (response.body.length > maxBytes) throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Compile output exceeded the byte limit.");
    if (name === "output.pdf" && response.body.toString("ascii", 0, 5) !== "%PDF-") {
      if (partial) continue;
      invalid();
    }
    if (blg) blgBytes -= response.body.length;
    await writeFile(workspaceFile(options.buildDir, name), response.body, { flag: "wx", mode: 0o600 });
    saved.add(name);
  }
  return saved;
}

export async function compileRemote(
  transport: WebTransport,
  credential: StoredCredential,
  projectId: string,
  options: RemoteCompileOptions,
): Promise<RawBuildResult> {
  const { origin } = canonicalIdentity({ origin: credential.origin, projectId });
  const { signal, root, rootDocId, engine } = options;
  const configuredEngine = (await projectCompiler(transport, credential, projectId, options))?.toLowerCase();
  if (engine !== "auto" && configuredEngine !== engine) {
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE",
      "Remote builds use the Overleaf project's configured compiler. A build request cannot override it.", {
        details: { requestedEngine: engine, configuredEngine: configuredEngine ?? "unknown" },
        nextAction: "Set the compiler in Overleaf, request auto, or use a compatible local target.",
      });
  }
  const { csrfToken } = await verifyWebSession(transport, credential, signal);
  const editorId = randomUUID();
  const response = await transport.request({
    origin, method: "POST", path: `/project/${projectId}/compile`, signal,
    headers: { ...sessionHeaders(credential), "Content-Type": "application/json", "X-CSRF-Token": csrfToken, Origin: origin },
    body: JSON.stringify({
      editorId, rootResourcePath: validateProjectRelativePath(root), rootDoc_id: rootDocId,
      compiler: configuredEngine, check: "silent", stopOnFirstError: false,
    }),
  }).catch(error => {
    if (error instanceof OverleafMcpError && (error.code === "TIMEOUT" || error.details?.status === 504)) throw timeout();
    throw error;
  });
  if ([408, 504].includes(response.status)) throw timeout();
  if (response.status === 429) throw new OverleafMcpError("RATE_LIMITED", "Overleaf compile rate limit reached.");
  if ([400, 422].includes(response.status)) throw new OverleafMcpError("INVALID_ARGS", "Overleaf rejected the compile settings.");
  if (response.status !== 200) invalid();
  const result = compileResponse.safeParse(parse(response));
  if (!result.success) invalid();
  const { status, outputFiles, clsiServerId, compilerVersion, compilerOutput } = result.data;
  const failure = compileFailure(status);
  const files = outputFiles ?? [];
  const remoteBuildId = result.data.buildId ?? files.find(file => file.build)?.build;
  const raw: RawBuildResult = {
    status: status === "success" ? "success" : "error", compilerVersion, compilerOutput, configuredEngine,
  };
  let saved;
  if (remoteBuildId) {
    if (files.some(file => file.build && file.build !== remoteBuildId)) invalid();
    assertNoCaseCollisions(files.map(file => file.path));
    raw.remoteContext = {
      projectId, editorId, remoteBuildId, clsiServerId: clsiServerId ?? "",
      outputManifest: files.map(({ path, type }) => ({ path, type })),
    };
    saved = await downloadOutputs(transport, credential, options, raw.remoteContext, files, !!failure);
  } else if (!failure && (files.length || raw.status === "success")) invalid();
  if (failure) {
    if (!compilerOutput && !saved?.size) throw failure;
    if (compilerOutput && !saved?.has("output.log")) {
      await writeFile(workspaceFile(options.buildDir, "output.log"), compilerOutput, { flag: "wx", mode: 0o600 });
    }
    throw new CompileErrorWithOutputs(failure, { ...raw, sourceVerification: "unverified" });
  }
  return raw;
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
