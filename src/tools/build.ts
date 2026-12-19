import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CompileRunner, noCompiler, type CompileAdapter } from "../latex/compiler.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { projectKey } from "../overleaf/project-resolver.js";
import { reconcile } from "../overleaf/reconcile.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { createSnapshot } from "../overleaf/snapshot.js";
import type { ProjectBinding, SourceSnapshot } from "../overleaf/types.js";
import { analyzeManuscript } from "./manuscript.js";
import { bindingFor, compareSources, gitFor, projectFor, scanLocal, webFor, workspaceInfo } from "./project.js";
import { actionAnnotations, buildProgressHandler, formatErrorResult, formatSuccessResult, type ToolRuntimeDeps } from "./shared.js";
import { formatBuildDetailsMarkdown } from "./format.js";

const buildSchema = z.object({
  project: z.string().min(1),
  target: z.enum(["auto", "remote", "latexmk", "docker", "tectonic"], {
    errorMap: () => ({ message: "Invalid compile target." }),
  }).optional(),
  engine: z.enum(["auto", "pdflatex", "xelatex", "lualatex"], {
    errorMap: () => ({ message: "Invalid engine." }),
  }).optional(),
  root: z.string().min(1).optional(),
  allowDivergedRemote: z.boolean().optional(),
  timeoutSec: z.number().int().positive().max(1800).optional(),
  pageLimit: z.number().int().positive().optional(),
}).strict("Unrecognized build arguments.");

type BuildArgs = z.infer<typeof buildSchema>;

async function remoteSource(deps: ToolRuntimeDeps, binding: ProjectBinding, signal: AbortSignal, args: BuildArgs) {
  const web = await webFor(deps, binding, binding.profile);
  const selected = args.root ?? binding.defaultRoot;
  const { remote, localDiverged } = await compareSources(deps, binding, web, signal, {
    verifyIfPresent: selected ? [validateProjectRelativePath(selected)] : [],
  });
  const compile: CompileAdapter = async options => {
    const { root } = options;
    const rootDocId = remote.entries.find(e => e.path === root)?.docId;
    if (!rootDocId) throw new OverleafMcpError("INVALID_ARGS", "The requested root is not a remote source document.");
    const raw = await web.compile(binding.projectId, { ...options, rootDocId, verifiedProject: remote });
    // Web compile has no source-revision pin. Keep the outputs even on a race.
    try {
      const after = await web.snapshot(binding.projectId, {
        policy: binding, verifyPaths: [root], signal: options.signal,
      });
      const matched = after.snapshotId === remote.snapshotId &&
        after.historyVersion === remote.historyVersion && after.compiler === remote.compiler &&
        after.entries.find(e => e.path === root)?.docId === rootDocId;
      raw.sourceVerification = matched ? "matched" : "changed";
    } catch (error) {
      if (options.signal?.aborted) throw error;
      raw.sourceVerification = error instanceof OverleafMcpError && error.code === "STALE_BASE"
        ? "changed" : "unverified";
    }
    return raw;
  };
  return { snapshot: remote, localDiverged, remote: compile };
}

interface BuildSource {
  snapshot: SourceSnapshot;
  localDiverged: boolean;
  remote?: CompileAdapter;
  workspace?: { rootDoc?: string; compiler?: string };
}

async function workspaceSource(deps: ToolRuntimeDeps, binding: ProjectBinding, signal: AbortSignal): Promise<BuildSource | undefined> {
  const info = workspaceInfo(deps, binding);
  if (info.useWorkspace) {
    const snapshot = await scanLocal(deps, info, true);
    const base = createSnapshot(info.key, binding.syncBackend, info.base);
    const localDiverged = info.associated && (binding.syncBackend === "web"
      ? reconcile(info.base, snapshot, base, { associated: true }).some(change => change.status !== "converged")
      : snapshot.snapshotId !== base.snapshotId);
    return {
      snapshot, localDiverged,
      workspace: { rootDoc: info.rootDoc, compiler: info.compiler },
    };
  }
  if (binding.syncBackend === "local" || info.associated) {
    throw new OverleafMcpError("INVALID_PATH", "The bound workspace is missing. Restore it before a local build.");
  }
  if (binding.syncBackend === "git") {
    const snapshot = await (await gitFor(deps, binding)).snapshot(binding, signal);
    return { snapshot, localDiverged: false };
  }
}

// Decide once, before execution. If auto selects Overleaf, re-analyze the
// actual remote source and enforce divergence policy on that same snapshot.
async function prepareBuild(
  deps: ToolRuntimeDeps, runner: CompileRunner, binding: ProjectBinding, args: BuildArgs, signal: AbortSignal,
) {
  if (binding.syncBackend === "local" && !workspaceInfo(deps, binding).exists) {
    throw new OverleafMcpError("INVALID_PATH", "Restore the local project directory before building.");
  }
  const explicit = args.target && args.target !== "auto" ? args.target : undefined;
  if (explicit && explicit !== "remote" && !deps.config.allowLocalCompile) {
    throw new OverleafMcpError("POLICY_DENIED", "Local compilation is disabled.");
  }
  const analyze = async (source: BuildSource) => {
    const { manuscript } = await analyzeManuscript(deps.config.homeDir, source.snapshot, {
      workspace: source.workspace, defaultRoot: binding.defaultRoot, root: args.root, engine: args.engine, signal,
    });
    return { source, manuscript };
  };
  let pending: Promise<BuildSource | undefined> | undefined;
  function remote() {
    return pending ??= remoteSource(deps, binding, signal, args).catch(error => {
      if (!explicit && error instanceof OverleafMcpError && ["AUTH_REQUIRED", "AUTH_EXPIRED"].includes(error.code)) {
        return undefined;
      }
      throw error;
    });
  }
  if ((explicit ?? binding.compileTarget) === "remote") {
    const source = await remote();
    if (source) return { ...await analyze(source), target: "remote" as const };
  }

  const tools = !explicit && deps.config.allowLocalCompile ? await deps.capabilities.localStatus?.() : undefined;
  const policy = {
    localOnly: binding.syncBackend === "local", projectKey: projectKey(binding), defaultTarget: binding.compileTarget,
  };
  // A native executable alone does not make an untrusted workspace a
  // candidate for local compilation or require access to a Git mirror.
  const local = deps.config.allowLocalCompile && (!tools || runner.autoTargets(policy).some(t => t !== "remote" && tools[t]));
  const workspace = local ? await workspaceSource(deps, binding, signal) : undefined;
  const initial = await analyze(workspace ?? await remote() ?? noCompiler());
  const { engine, bibliography } = initial.manuscript.detection;
  const target = explicit ?? await runner.resolveTarget({
    target: "auto", ...policy, tools, engine, bibliography, signal,
    remoteAvailable: async () => !!await remote(),
  });
  const prepared = target === "remote" && workspace ? await analyze(await remote() ?? noCompiler()) : initial;
  return { ...prepared, target };
}

export function registerBuild(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool("overleaf_build", {
    description: "Compile a snapshot with latexmk, Docker, Tectonic preview or Overleaf. Remote builds omit unpublished edits.",
    annotations: actionAnnotations,
    inputSchema: buildSchema,
  }, async (args, extra) => {
    try {
      const project = await projectFor(deps, args.project);
      const release = deps.state.acquireProjectLock(project);
      try {
        const runner = new CompileRunner(deps.config, deps.state);
        const progress = buildProgressHandler(extra);
        await progress(0, 3, "Checking source and compiler availability");
        const binding = project.binding ?? bindingFor(deps, project);
        const { source, manuscript, target } = await prepareBuild(deps, runner, binding, args, extra.signal);
        await progress(1, 3, "Compiling " + manuscript.root + " with " + target);
        // Keep progress strictly increasing below the final step, even for
        // remote builds that don't report intermediate compiler phases.
        let updates = 0;
        const compiling = (message: string) => progress(3 - 1 / ++updates, 3, message);
        const heartbeat = extra._meta?.progressToken === undefined ? undefined : setInterval(() => {
          void compiling("Still compiling with " + target).catch(() => {});
        }, deps.config.heartbeatMs).unref();
        const summary = await runner.run({
          ...manuscript, target, snapshot: source.snapshot, localDiverged: source.localDiverged,
          engine: manuscript.detection.engine, requestedEngine: args.engine ?? "auto", bibliography: manuscript.detection.bibliography,
          profile: binding.profile, workspaceId: binding.workspaceId, allowDivergedRemote: args.allowDivergedRemote,
          pageLimit: args.pageLimit, signal: extra.signal, timeoutSec: args.timeoutSec,
          remote: source.remote, progress: compiling,
        }).finally(() => clearInterval(heartbeat));
        await progress(3, 3, "Build diagnostics and artifacts saved");
        const notice = target === "remote"
          ? (source.localDiverged ? " Unpublished local edits were omitted." : "") +
            (summary.sourceVerification === "matched" ? "" : " The remote source could not be confirmed unchanged.")
          : summary.compatibilityWarning ? " " + summary.compatibilityWarning : "";
        return formatSuccessResult(
          `**${target} build ${summary.status}** · ${summary.errors} errors, ${summary.warnings} warnings. Build \`${summary.buildId}\`.${notice}` +
            formatBuildDetailsMarkdown(summary),
          { ...summary, projectId: project.projectId, untrusted: true },
        );
      } finally {
        release();
      }
    } catch (error) {
      return formatErrorResult(error);
    }
  });
}
