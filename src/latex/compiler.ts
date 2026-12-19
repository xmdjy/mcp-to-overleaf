import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, posix, sep } from "node:path";
import { MAX_ASSET_BYTES, MAX_LOG_BYTES, type Config } from "../config.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { readBlob, readRegularFile, sha256, workspaceFile } from "../overleaf/snapshot.js";
import type { StateStore } from "../overleaf/state-store.js";
import type { CompileTarget, LocalTool, RemoteBuildContext, SourceSnapshot } from "../overleaf/types.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { compilerEnv, runProcess } from "../utils/process-runner.js";
import { createBuildDirectory, outputPdf, pruneBuilds, writeSummary } from "./artifacts.js";
import { inspectImageArgs, runContainer } from "./docker.js";
import { parseDiagnostics } from "./diagnostics.js";

export interface RawBuildResult {
  status: "success" | "error";
  sourceVerification?: "matched" | "changed" | "unverified";
  remoteContext?: RemoteBuildContext;
  compilerVersion?: string;
  compilerOutput?: string;
  engine?: string;
  configuredEngine?: string;
}

/** A failed compiler service can still return build-scoped diagnostic files. */
export class CompileErrorWithOutputs extends OverleafMcpError {
  constructor(error: OverleafMcpError, readonly result: RawBuildResult) {
    super(error.code, error.message, error);
  }
}

export type CompileAdapter = (args: {
  buildDir: string;
  root: string;
  engine: string;
  signal?: AbortSignal;
}) => Promise<RawBuildResult>;

interface TargetOptions {
  target?: CompileTarget | "auto";
  defaultTarget?: CompileTarget;
  /** A synced workspace also produces a "local" snapshot. Only the binding establishes local-only provenance. */
  localOnly?: boolean;
  projectKey?: string;
  engine: string;
  bibliography?: string;
  remoteAvailable?: boolean | (() => Promise<boolean>);
  tools?: Partial<Record<LocalTool, boolean>>;
  signal?: AbortSignal;
}

export interface CompileRequest extends TargetOptions {
  snapshot: SourceSnapshot;
  /** Caller preference before manuscript detection. */
  requestedEngine?: string;
  localDiverged: boolean;
  allowDivergedRemote?: boolean;
  root: string;
  rootSource?: string;
  candidates?: string[];
  candidatesTruncated?: boolean;
  detection?: object;
  profile?: string;
  workspaceId?: string;
  pageLimit?: number;
  timeoutSec?: number;
  progress?: (message: string) => Promise<void>;
  remote?: CompileAdapter;
}

type LocalTarget = Exclude<CompileTarget, "remote">;

function engineName(engine: string) {
  if (engine === "auto") return "pdflatex";
  if (engine === "pdflatex" || engine === "xelatex" || engine === "lualatex") return engine;
  throw new OverleafMcpError("INVALID_ARGS", "Invalid TeX engine.");
}

function latexmkArgs(root: string, engine: string, out: string, shellEscape: boolean) {
  const mode = { pdflatex: "-pdf", xelatex: "-xelatex", lualatex: "-lualatex" }[engineName(engine)];
  return [
    "-norc", mode, "-synctex=1", "-recorder", "-interaction=nonstopmode", "-file-line-error",
    shellEscape ? "-shell-escape" : "-no-shell-escape", "-outdir=" + out, "./" + root,
  ];
}

async function stageSnapshot(homeDir: string, src: string, snapshot: SourceSnapshot, signal: AbortSignal) {
  await mkdir(src, { mode: 0o700 });
  for (const entry of snapshot.entries) {
    if (signal.aborted) cancelled();
    const bytes = await readBlob(homeDir, entry.sha256);
    await writeFile(workspaceFile(src, entry.path, true), bytes, { flag: "wx", mode: 0o600 });
  }
}

// Copy only the expected, bounded regular files. In particular, a malicious
// output symlink must never turn the server into an arbitrary file reader.
async function collectOutputs(out: string, buildDir: string, root: string, consoleOutput: string) {
  const files = new Set(await readdir(out));
  const stem = posix.parse(root).name;
  for (const ext of ["pdf", "log", "synctex", "synctex.gz", "blg", "aux"]) {
    const name = stem + "." + ext;
    const dest = join(buildDir, "output." + ext);
    if (files.has(name)) {
      const cap = ext === "pdf" || ext.startsWith("synctex") ? MAX_ASSET_BYTES : MAX_LOG_BYTES;
      const bytes = await readRegularFile(workspaceFile(out, name), cap);
      await writeFile(dest, bytes, { mode: 0o600, flag: "wx" });
    } else if (ext === "log" && consoleOutput) {
      await writeFile(dest, consoleOutput, { mode: 0o600, flag: "wx" });
    }
  }
}

export function noCompiler(): never {
  throw new OverleafMcpError("NO_COMPATIBLE_COMPILER", "No compatible compiler is available.", {
    nextAction: "Prepare a local TeX Live Docker image or authenticate with auth --mode web. For trusted sources you can explicitly select latexmk or tectonic.",
  });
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
function toolchain(raw: RawBuildResult, log: string, localEngine?: string) {
  const banner = log.match(/^This is (pdfTeX|XeTeX|Lua(?:HB)?TeX), Version ([\d.-]{1,80})/);
  const engines: Record<string, string> = {
    pdfTeX: "pdflatex",
    XeTeX: "xelatex",
    LuaTeX: "lualatex",
    LuaHBTeX: "lualatex",
  };
  const observedEngine = raw.engine ?? (banner && engines[banner[1]]) ?? raw.configuredEngine ?? localEngine ?? "unknown";
  return {
    observedEngine,
    engineSource: raw.engine ? "compiler" : banner ? "log" : raw.configuredEngine ? "project" : localEngine ? "local" : "unknown",
    compilerVersion: raw.compilerVersion ?? banner?.[2] ?? "unknown",
  };
}

export class CompileRunner {
  constructor(
    private readonly config: Pick<Config, "homeDir" | "timeoutSec" | "allowLocalCompile" | "allowShellEscape" | "dockerImage" | "trustedProjects">,
    private readonly state: Pick<StateStore, "saveBuild">,
    private readonly processRunner?: typeof runProcess,
  ) {}

  private async probe(command: string, args: string[], signal?: AbortSignal) {
    try {
      const result = await (this.processRunner ?? runProcess)(command, args, {
        cwd: this.config.homeDir, env: compilerEnv(), timeoutMs: 5000, maxOutputBytes: 65536, signal,
      });
      return result.code === 0;
    } catch (error) {
      if (signal?.aborted) cancelled();
      if (error instanceof OverleafMcpError && error.code !== "CANCELLED") return false;
      throw error;
    }
  }

  private imageAvailable(signal?: AbortSignal) {
    return this.probe("docker", inspectImageArgs(this.config.dockerImage), signal);
  }

  autoTargets({ localOnly, projectKey, defaultTarget }: Pick<TargetOptions, "localOnly" | "projectKey" | "defaultTarget">) {
    const trusted = localOnly || (projectKey && this.config.trustedProjects.includes(projectKey));
    const order: CompileTarget[] = trusted ? ["latexmk", "docker", "tectonic", "remote"] : ["docker", "remote"];
    if (defaultTarget) order.unshift(defaultTarget);
    return [...new Set(order)];
  }

  /** Choose once, before any compiler is invoked. A LaTeX error is a build
   * result and never an invitation to retry against a different source. */
  async resolveTarget(options: TargetOptions): Promise<CompileTarget> {
    const { target, defaultTarget, engine, bibliography, tools, signal, remoteAvailable } = options;
    if (signal?.aborted) cancelled();
    if (target && target !== "auto") {
      if (target !== "remote" && !this.config.allowLocalCompile) {
        throw new OverleafMcpError("POLICY_DENIED", "Local compilation is disabled by OVERLEAF_MCP_ALLOW_LOCAL_COMPILE.");
      }
      return target;
    }
    for (const candidate of this.autoTargets(options)) {
      if (candidate === "remote") {
        if (typeof remoteAvailable === "function" ? await remoteAvailable() : remoteAvailable) return candidate;
        continue;
      }
      if (!this.config.allowLocalCompile || tools?.[candidate] === false) continue;
      if (candidate === "latexmk") {
        if (!tools?.latexmk && !(await this.probe("latexmk", ["-norc", "-v"], signal))) continue;
        if (!(await this.probe(engineName(engine), ["--version"], signal))) continue;
        if ((bibliography === "biber" || bibliography === "bibtex") &&
          !(await this.probe(bibliography, ["--version"], signal))) continue;
        return candidate;
      }
      if (candidate === "docker" && await this.imageAvailable(signal)) return candidate;
      if (candidate === "tectonic" && (candidate === defaultTarget || (engine === "xelatex" && bibliography !== "biber")) &&
        (tools?.tectonic || await this.probe("tectonic", ["--version"], signal))) return candidate;
    }
    noCompiler();
  }

  private async compileLocal(
    target: LocalTarget, request: CompileRequest, root: string, buildDir: string, signal: AbortSignal,
  ): Promise<RawBuildResult> {
    const { engine, snapshot } = request;
    const { dockerImage, homeDir, allowShellEscape } = this.config;
    // latexmk builds downstream commands of its own. Keep shell metacharacters
    // out of its input filename even though we never use a shell to start it.
    if (!snapshot.entries.some(entry => entry.path === root) || !/^[\p{L}\p{N}\p{M} ./_-]+\.(?:tex|ltx|latex)$/iu.test(root)) {
      throw new OverleafMcpError("INVALID_ARGS", "Choose a TeX root in the snapshot without shell metacharacters.");
    }
    if (target === "docker" && !(await this.imageAvailable(signal))) {
      throw new OverleafMcpError("COMPILER_NOT_FOUND", "The configured Docker image is unavailable locally.", {
        nextAction: "Start Docker and run docker pull " + dockerImage + " before retrying.",
      });
    }
    // Windows searches the working directory before PATH for executables.
    if (target !== "docker" && process.platform === "win32" &&
        snapshot.entries.some(e => /^[^/]+\.(exe|cmd|com|bat|dll)$/i.test(e.path))) {
      throw new OverleafMcpError("POLICY_DENIED", "Remove project executables from the source root or use Docker.");
    }
    const src = join(buildDir, "src");
    const out = join(buildDir, "out");
    await stageSnapshot(homeDir, src, snapshot, signal);
    await mkdir(out, { mode: 0o700 });
    const args = target === "tectonic"
      ? ["--synctex", "--keep-logs", "--untrusted", "--outdir", out, "./" + root]
      : latexmkArgs(root, engine, target === "docker" ? "/out" : out, allowShellEscape === true);
    const execute = this.processRunner ?? runProcess;
    await request.progress?.("Compiling the source snapshot with " + target);
    if (signal.aborted) cancelled();
    let result;
    try {
      const timeoutMs = 1000 * (request.timeoutSec ?? this.config.timeoutSec);
      result = target === "docker"
        ? await runContainer(execute, dockerImage, { source: src }, out, ["latexmk", ...args], { cwd: buildDir, signal, timeoutMs })
        : await execute(target, args, { env: compilerEnv(), cwd: src, signal, timeoutMs });
    } catch (error) {
      if (error instanceof OverleafMcpError && error.code === "CAPABILITY_UNAVAILABLE") {
        throw new OverleafMcpError("COMPILER_NOT_FOUND", "Could not start " + target + ".", {
          nextAction: "Install " + target + " on PATH or choose another compile target.",
        });
      }
      throw error;
    }
    if (signal.aborted) cancelled();
    const compilerOutput = [result.stdout, result.stderr].filter(Boolean).join("\n");
    await collectOutputs(out, buildDir, root, compilerOutput);
    await rm(src, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
    return {
      status: result.code === 0 && outputPdf(buildDir) ? "success" : "error",
      engine: target === "tectonic" ? "tectonic" : undefined,
      sourceVerification: "matched",
      compilerOutput,
    };
  }

  async run(request: CompileRequest) {
    const { snapshot, localDiverged, pageLimit, profile, workspaceId, signal } = request;
    const { homeDir } = this.config;
    if (signal?.aborted) cancelled();
    const target = await this.resolveTarget({
      ...request, target: request.target ?? (request.remote && !request.defaultTarget ? "remote" : "auto"),
      projectKey: snapshot.projectKey, remoteAvailable: request.remoteAvailable ?? !!request.remote,
    });
    if (target === "remote" && localDiverged && !request.allowDivergedRemote) {
      throw new OverleafMcpError("LOCAL_DIVERGED", "A remote build would omit unpublished workspace edits.", {
        nextAction: "Review the diff or set allowDivergedRemote to compile only the remote snapshot.",
      });
    }
    const root = validateProjectRelativePath(request.root);
    const timeout = AbortSignal.timeout(1000 * (request.timeoutSec ?? this.config.timeoutSec));
    const buildSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const directory = await createBuildDirectory(homeDir);
    const { buildId, buildDir } = directory;
    const requestedEngine = request.requestedEngine ?? request.engine;
    let failure: OverleafMcpError | undefined;
    let retained = false;
    try {
      const raw = target === "remote"
        ? await (request.remote ?? noCompiler)({ buildDir, root, engine: requestedEngine, signal: buildSignal })
          .catch(error => {
            if (!(error instanceof CompileErrorWithOutputs)) throw error;
            failure = error;
            return error.result;
          })
        : await this.compileLocal(target, request, root, buildDir, buildSignal);
      if (buildSignal.aborted) cancelled();
      const logs = await readLogs(buildDir);
      const { observedEngine: engine, engineSource, compilerVersion } = toolchain(
        raw, logs.log, target === "remote" || target === "tectonic" ? undefined : engineName(request.engine),
      );
      const buildIdentityHash = sha256(JSON.stringify([snapshot.manifestHash, root, engine, compilerVersion, target]));
      const prefix = join(buildDir, "src") + sep;
      function logicalPaths(text: string) {
        if (target === "remote") return text;
        if (target === "docker") return text.replace(/(^|[\s("'`])\/src\//gm, "$1");
        return text.replaceAll(prefix, "").replaceAll(prefix.replaceAll("\\", "/"), "");
      }
      const analysis = parseDiagnostics({
        log: logicalPaths(logs.log), blg: logicalPaths(logs.blg), aux: logs.aux,
        compilerOutput: !logs.log || raw.status === "error" ? logicalPaths(raw.compilerOutput ?? "") : undefined,
        pageLimit,
      });
      if (target !== "remote") {
        for (const item of analysis.diagnostics) {
          if (item.file) item.file = item.file.replaceAll("\\", "/");
        }
      }
      const details = {
        buildId, snapshotId: snapshot.snapshotId, buildIdentityHash, root, target, engine, status: raw.status,
      } as const;
      const { sourceVerification } = raw;
      const preview = target === "tectonic" ? {
        purpose: "preview", compatibility: "unverified",
        compatibilityWarning: "Tectonic is a XeTeX-based preview. Compatibility with " + request.engine + " is unverified.",
      } : {};
      const dockerImage = target === "docker" ? this.config.dockerImage : undefined;
      const syncTeXPrefix = target === "remote" ? "/compile/" : target === "docker" ? "/src/" : prefix;
      const { detection, rootSource, candidates, candidatesTruncated } = request;
      const summary = {
        ...details, backend: snapshot.backend, compilerVersion, sourceVerification, localDiverged, pdfPath: outputPdf(buildDir),
        requestedEngine, configuredEngine: raw.configuredEngine, observedEngine: engine, engineSource,
        errorCode: failure?.code,
        ...analysis, ...preview, dockerImage, detection, rootSource, candidates, candidatesTruncated,
      };
      await writeSummary(buildDir, summary);
      if (buildSignal.aborted) cancelled();

      // Keep all free-form diagnostic text in the private build directory.
      const { errors, warnings, pageCount } = analysis;
      const expired = this.state.saveBuild({
        ...details,
        projectKey: snapshot.projectKey,
        buildDir,
        summaryJson: JSON.stringify({
          profile, workspaceId, sourceVerification, errors, warnings, pageCount, pageLimit, localDiverged, dockerImage, syncTeXPrefix,
        }),
        remoteContextJson: raw.remoteContext && JSON.stringify(raw.remoteContext),
      });
      retained = true;
      await pruneBuilds(homeDir, expired);
      if (failure) {
        throw new OverleafMcpError(failure.code, failure.message, {
          retryable: failure.retryable,
          nextAction: [failure.nextAction, "Read diagnostics with overleaf_artifact for build " + buildId + "."].filter(Boolean).join(" "),
          details: { ...failure.details, buildId, requestedEngine, observedEngine: engine, errors, warnings },
        });
      }
      return summary;
    } catch (error) {
      if (retained) throw error;
      await pruneBuilds(homeDir, [directory]);
      if (signal?.aborted) cancelled();
      if (timeout.aborted || (error instanceof OverleafMcpError && error.code === "TIMEOUT")) {
        throw new OverleafMcpError("COMPILE_TIMEOUT", "The compilation timed out.");
      }
      throw error;
    }
  }
}
