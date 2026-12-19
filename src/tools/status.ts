import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isBuildStale } from "../latex/artifacts.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import type { SourceSnapshot } from "../overleaf/types.js";
import { projectKey } from "../overleaf/project-resolver.js";
import { reconcile } from "../overleaf/reconcile.js";
import { createSnapshot } from "../overleaf/snapshot.js";
import { analyzeManuscript } from "./manuscript.js";
import { buildComparison, compareSync, projectFor, scanLocal, webFor, workspaceInfo, type Project } from "./project.js";
import {
  buildProgressHandler,
  formatErrorResult,
  formatSuccessResult,
  readOnlyAnnotations,
  type ToolRuntimeDeps,
} from "./shared.js";

async function projectStatus(deps: ToolRuntimeDeps, project: Project, refresh: boolean, signal: AbortSignal, root?: string) {
  const { binding } = project;
  const latest = deps.state.latestBuild(projectKey(project));
  function build(source?: SourceSnapshot, basis: "web" | "workspace" = "workspace") {
    return latest && {
      buildId: latest.buildId, snapshotId: latest.snapshotId, target: latest.target, status: latest.status,
      stale: isBuildStale(latest, source), stalenessBasis: source ? basis : "build_only",
    };
  }

  async function analysis(snapshot: SourceSnapshot, workspace?: ReturnType<typeof workspaceInfo>) {
    const source = { backend: snapshot.backend, snapshotId: snapshot.snapshotId };
    try {
      const { manuscript } = await analyzeManuscript(deps.config.homeDir, snapshot, {
        root, defaultRoot: binding?.defaultRoot, workspace, signal,
      });
      return { ...source, ...manuscript };
    } catch (error) {
      if (!(error instanceof OverleafMcpError) || error.code === "CANCELLED") throw error;
      // Keep sync/auth information useful even if no main document is selectable.
      const { code, message, nextAction, details } = error;
      return { ...source, candidates: details?.candidates, rootError: { code, message, nextAction } };
    }
  }

  if (!binding) {
    if (refresh) {
      try {
        const web = await webFor(deps, project, latest && JSON.parse(latest.summaryJson).profile);
        const remote = await web.snapshot(project.projectId, { signal, verifyRoot: true });
        return { latestBuild: build(remote, "web"), ...await analysis(remote) };
      } catch (error) {
        if (!(error instanceof OverleafMcpError) || error.code === "CANCELLED") throw error;
        return { latestBuild: build(), sync: { remoteError: error.code } };
      }
    }
    return { latestBuild: build() };
  }
  const identity = { workspaceId: binding.workspaceId, managed: !binding.localRoot };
  let info;
  try {
    info = workspaceInfo(deps, binding);
  } catch (error) {
    if (!(error instanceof OverleafMcpError)) throw error;
    return { workspace: { ...identity, available: false, error: error.code }, latestBuild: build() };
  }
  const workspace = { ...identity, localRoot: info.localRoot, available: info.exists };
  const base = createSnapshot(info.key, binding.syncBackend, info.base);
  const recovery = deps.state.recoveryOperations(info.key);
  const baseline = { associated: info.associated, baseSnapshotId: base.snapshotId, backend: binding.syncBackend,
    pullRecovery: project.pullRecovery,
    ...(recovery.length && { recovery, requiresPull: true }) };
  // Normal status compares local files to the reconciled base. Only refresh
  // checks live divergence, without advancing the baseline.
  let remoteError;
  if (refresh && binding.syncBackend !== "local") {
    let release;
    try {
      if (binding.syncBackend === "git") release = deps.state.acquireProjectLock(project);
      const { changes, remote, local, localDiverged, info: current } = await compareSync(deps, binding, signal, "status");
      const refreshed = { ...current, rootDoc: remote.root, compiler: remote.compiler };
      const workspaceBuild = build(buildComparison(local, current, latest?.target));
      const compareRemote = latest?.target === "remote" && remote.backend === "web";
      const remoteBuild = compareRemote ? build(remote, "web") : undefined;
      const latestBuild = remoteBuild && workspaceBuild && current.useWorkspace
        ? { ...workspaceBuild, stalenessBasis: "workspace_and_web", workspaceStale: workspaceBuild.stale,
            remoteStale: remoteBuild.stale, stale: workspaceBuild.stale || remoteBuild.stale }
        : remoteBuild ?? workspaceBuild;
      return {
        workspace, latestBuild,
        ...await (current.useWorkspace ? analysis(local, refreshed) : analysis(remote)),
        sync: {
          ...baseline, snapshotId: local.snapshotId, localDiverged, remoteSnapshotId: remote.snapshotId,
          ...("gitCommit" in remote && { gitCommit: remote.gitCommit, branch: remote.branch }),
          incoming: changes.filter(c => c.status === "incoming").length,
          outgoing: changes.filter(c => c.status === "outgoing").length,
          conflicts: changes.filter(c => c.status === "conflict" || c.status === "first_association_conflict").length,
        },
      };
    } catch (error) {
      if (!(error instanceof OverleafMcpError) || error.code === "CANCELLED") throw error;
      remoteError = error.code;
    } finally {
      release?.();
    }
  }
  const local = info.exists || info.associated ? await scanLocal(deps, info) : undefined;
  const sync = {
    ...baseline, snapshotId: local?.snapshotId, remoteError,
    localDiverged: !!local && reconcile(info.base, local, base).some(c => c.status !== "converged"),
  };
  return { workspace, latestBuild: build(buildComparison(local, info, latest?.target)), sync, ...(local && info.useWorkspace && await analysis(local, info)) };
}

export function registerStatus(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool(
    "overleaf_status",
    {
      description:
        "Check authentication, local tools and project prerequisites. Refresh to compare with the bound remote.",
      annotations: readOnlyAnnotations,
      inputSchema: z
        .object({ project: z.string().min(1).optional(), root: z.string().min(1).optional(), refresh: z.boolean().optional() })
        .strict("Unrecognized status arguments."),
    },
    async (args, extra) => {
      try {
        const progress = buildProgressHandler(extra);
        const project = args.project ? await projectFor(deps, args.project) : undefined;
        await progress(0, 1, "Checking tools and authentication");
        const status = await deps.capabilities.status({ project, refresh: args.refresh });
        const refresh = !!args.refresh && (project?.binding?.syncBackend === "git" || status.source.web);
        const details = project && await projectStatus(deps, project, refresh, extra.signal, args.root);
        if (details?.workspace) status.source.local = details.workspace.available;
        await progress(1, 1, "Checks complete");
        const tools = Object.entries(status.local)
          .filter(([, present]) => present)
          .map(([name]) => name);
        const text = [
          "**" + status.profile + "** at " + status.origin,
          status.project && "Project " + status.project.projectId + " · " + (status.project.syncBackend ?? "unbound"),
          details?.workspace && "localRoot" in details.workspace && details.workspace.localRoot &&
            "Workspace `" + details.workspace.localRoot + "`",
          details && "detection" in details && details.detection &&
            "Root " + details.root + " · " + details.detection.engine + " (" + details.detection.source + ")",
          details && "candidates" in details && Array.isArray(details.candidates) && details.candidates.length > 1 &&
            "Root candidates: " + details.candidates.map(c => "`" + c + "`").join(", "),
          details && "rootError" in details && details.rootError?.message,
          "Web " + status.auth.web + " · Git " + status.auth.git,
          details?.sync && "requiresPull" in details.sync && details.sync.requiresPull && "Reconcile with overleaf_pull before publishing.",
          details?.sync && "incoming" in details.sync &&
            `Sync: ${details.sync.incoming} incoming, ${details.sync.outgoing} outgoing, ${details.sync.conflicts} conflicts`,
          details?.sync && "localDiverged" in details.sync && details.sync.localDiverged && "Local edits differ from the baseline.",
          details?.latestBuild && "remoteStale" in details.latestBuild &&
            `Build comparison: workspace ${details.latestBuild.workspaceStale ? "stale" : "current"}, Web ${details.latestBuild.remoteStale ? "stale" : "current"}`,
          details?.latestBuild && `Latest build ${details.latestBuild.buildId} · ${details.latestBuild.stale ? "stale" : details.latestBuild.status}`,
          "Local tools " + (tools.join(", ") || "none detected"),
        ]
          .filter(Boolean)
          .join("\n\n");
        return formatSuccessResult(text, { ...status, ...details });
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
