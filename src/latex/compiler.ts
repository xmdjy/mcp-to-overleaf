import { readdir } from "node:fs/promises";
import { MAX_LOG_BYTES, type Config } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { readRegularFile, sha256, workspaceFile } from "../overleaf/snapshot.js";
import type { StateStore } from "../overleaf/state-store.js";
import type { CompileTarget, RemoteBuildContext, SourceSnapshot } from "../overleaf/types.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { createBuildDirectory, outputPdf, pruneBuilds, writeSummary } from "./artifacts.js";
import { parseDiagnostics } from "./diagnostics.js";

export interface RawBuildResult {
  status: "success" | "error";
  sourceVerification?: "matched" | "changed" | "unverified";
  remoteContext?: RemoteBuildContext;
  compilerVersion?: string;
  compilerOutput?: string;
  engine?: string;
}

export type CompileAdapter = (args: {
  buildDir: string;
  root: string;
  engine: string;
  signal?: AbortSignal;
}) => Promise<RawBuildResult>;

export interface CompileRequest {
  snapshot: SourceSnapshot;
  localDiverged: boolean;
  allowDivergedRemote?: boolean;
  target?: CompileTarget | "auto";
  root: string;
  engine: string;
  profile?: string;
  workspaceId?: string;
  pageLimit?: number;
  timeoutSec?: number;
  signal?: AbortSignal;
  remote: CompileAdapter;
}

async function readLogs(buildDir: string) {
  const files = await readdir(buildDir);
  async function readMatching(pattern: RegExp) {
    const chunks = [];
    let remaining = MAX_LOG_BYTES;
    for (const name of files.filter(name => pattern.test(name)).sort()) {
      const bytes = await readRegularFile(workspaceFile(buildDir, name), remaining);
      remaining -= bytes.length;
      chunks.push(bytes.toString("utf8"));
    }
    return chunks.join("\n");
  }
  const log = await readMatching(/^output\.log$/);
  const blg = await readMatching(/\.blg$/);
  const aux = await readMatching(/\.aux$/);
  return { log, blg, aux };
}

function cancelled(): never {
  throw new OverleafMcpError("CANCELLED", "Build cancelled.");
}

// Some Web deployments report only an output manifest. In that case the
// first TeX log line can identify the actual toolchain used for this build.
function toolchain(raw: RawBuildResult, log: string, requested: string) {
  const banner = log.match(/^This is (pdfTeX|XeTeX|Lua(?:HB)?TeX), Version ([\d.-]{1,80})/);
  const engines: Record<string, string> = {
    pdfTeX: "pdflatex",
    XeTeX: "xelatex",
    LuaTeX: "lualatex",
    LuaHBTeX: "lualatex",
  };
  return {
    engine: raw.engine ?? (banner && engines[banner[1]]) ?? requested,
    compilerVersion: raw.compilerVersion ?? banner?.[2] ?? "unknown",
  };
}

export class CompileRunner {
  constructor(
    private readonly config: Pick<Config, "homeDir" | "timeoutSec">,
    private readonly state: Pick<StateStore, "saveBuild">,
  ) {}

  async run(request: CompileRequest) {
    const { snapshot, localDiverged, pageLimit, profile, workspaceId, signal } = request;
    const { homeDir } = this.config;
    if (signal?.aborted) cancelled();
    const target = !request.target || request.target === "auto" ? "remote" : request.target;
    if (target !== "remote") {
      throw new OverleafMcpError("NO_COMPATIBLE_COMPILER", "The requested compile target is unavailable.");
    }
    if (localDiverged && !request.allowDivergedRemote) {
      throw new OverleafMcpError("LOCAL_DIVERGED", "A remote build would omit unpublished workspace edits.", {
        nextAction: "Review the diff or set allowDivergedRemote to compile only the remote snapshot.",
      });
    }
    const root = validateProjectRelativePath(request.root);
    const timeout = AbortSignal.timeout(1000 * (request.timeoutSec ?? this.config.timeoutSec));
    const buildSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const directory = await createBuildDirectory(homeDir);
    const { buildId, buildDir } = directory;
    try {
      const raw = await request.remote({ buildDir, root, engine: request.engine, signal: buildSignal });
      if (buildSignal.aborted) cancelled();
      const logs = await readLogs(buildDir);
      const { engine, compilerVersion } = toolchain(raw, logs.log, request.engine);
      const buildIdentityHash = sha256(JSON.stringify([snapshot.manifestHash, root, engine, compilerVersion, target]));
      const analysis = parseDiagnostics({ ...logs, compilerOutput: raw.compilerOutput, pageLimit });
      const details = {
        buildId, snapshotId: snapshot.snapshotId, buildIdentityHash, root, target, engine, status: raw.status,
      } as const;
      const { sourceVerification } = raw;
      const summary = { ...details, compilerVersion, sourceVerification, localDiverged, pdfPath: outputPdf(buildDir), ...analysis };
      await writeSummary(buildDir, summary);
      if (buildSignal.aborted) cancelled();

      // Keep all free-form diagnostic text in the private build directory.
      const { errors, warnings, pageCount } = analysis;
      const expired = this.state.saveBuild({
        ...details,
        projectKey: snapshot.projectKey,
        buildDir,
        summaryJson: JSON.stringify({ profile, workspaceId, sourceVerification, errors, warnings, pageCount, pageLimit, localDiverged }),
        remoteContextJson: raw.remoteContext && JSON.stringify(raw.remoteContext),
      });
      await pruneBuilds(homeDir, expired);
      return summary;
    } catch (error) {
      await pruneBuilds(homeDir, [directory]);
      if (signal?.aborted) cancelled();
      if (timeout.aborted || (error instanceof OverleafMcpError && error.code === "TIMEOUT")) {
        throw new OverleafMcpError("COMPILE_TIMEOUT", "The compilation timed out.");
      }
      throw error;
    }
  }
}

