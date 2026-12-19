import { mkdir } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ensureWorkspace } from "../backends/local/workspace.js";
import type { WebBackend } from "../backends/web/client.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { createIgnoreMatcher } from "../overleaf/policy.js";
import { projectKey } from "../overleaf/project-resolver.js";
import { applyIncoming } from "../overleaf/reconcile.js";
import { sha256 } from "../overleaf/snapshot.js";
import type { ProjectBinding, SyncBackend } from "../overleaf/types.js";
import { bindingFor, compareSync, localPath, projectFor, type Project } from "./project.js";
import { actionAnnotations, buildProgressHandler, formatErrorResult, formatSuccessResult, type ToolRuntimeDeps } from "./shared.js";

type Comparison = Awaited<ReturnType<typeof compareSync>>;

function describeChanges({ changes, info, local, remote, recovery }: Comparison) {
  const differences = changes.filter(c => c.status !== "converged").map(c => ({
    path: c.path, status: c.status, kind: (c.remote ?? c.local ?? c.base)?.kind,
    baseHash: c.base?.sha256, localHash: c.local?.sha256, remoteHash: c.remote?.sha256,
    docId: c.remote?.docId, docVersion: c.remote?.docVersion, fileId: c.remote?.fileId,
    action: !c.local || !c.remote ? (c.base ? "delete" : "add") : "modify",
  }));
  return {
    backend: remote.backend, localRoot: info.localRoot, root: remote.root,
    snapshotId: remote.snapshotId, localSnapshotId: local.snapshotId,
    ...("gitCommit" in remote
      ? { gitCommit: remote.gitCommit, branch: remote.branch }
      : { historyVersion: remote.historyVersion }),
    ...(recovery.length && { recovery }),
    changes: differences,
    conflicts: differences.filter(c => c.status === "conflict" || c.status === "first_association_conflict")
      .map(c => ({ ...c })),
  };
}

// Persist only deterministic metadata. Include converged paths, entity IDs and the destination
// so neither a rebind nor a remote replacement with identical bytes can reuse an old preview.
export function planJson(comparison: Comparison) {
  const { info, local, remote, recovery } = comparison;
  const revision = "gitCommit" in remote ? [remote.gitCommit, remote.branch]
    : [remote.compiler, remote.historyVersion, remote.rootDoc_id, remote.folderIds];
  return JSON.stringify({
    targetDir: info.policy.localRoot,
    profile: info.policy.profile,
    workspaceHash: sha256(JSON.stringify([info.localRoot, info.policy.workspaceId, info.policy.profile, info.policy.syncBackend,
      info.policy.reviewPolicy, info.policy.include, info.policy.exclude, info.policy.roots, info.policy.defaultRoot])),
    baseHash: sha256(JSON.stringify([info.associated, info.base, recovery])),
    localHash: local.manifestHash,
    remoteHash: sha256(JSON.stringify([remote.root, revision, remote.entries])),
    changes: describeChanges(comparison).changes,
  });
}

async function reviewStatus(web: WebBackend, project: ProjectBinding, comparison: Comparison, signal: AbortSignal) {
  const policy = project.reviewPolicy;
  const changed = new Set(comparison.changes.filter(c => c.status !== "converged").map(c => c.path));
  try {
    const { coverage, threads } = await web.comments(project.projectId, { status: "all", signal });
    const paths = [...new Set(threads.flatMap(t => t.path && changed.has(t.path) ? [t.path] : []))];
    return { policy, coverage, paths, atRisk: paths.length ? true : coverage === "complete" ? false : null };
  } catch (error) {
    if (!(error instanceof OverleafMcpError) || error.code !== "CAPABILITY_UNAVAILABLE") throw error;
    return { policy, coverage: "unsupported", paths: [], atRisk: null };
  }
}

export async function previewChanges(
  deps: ToolRuntimeDeps, project: Project, direction: "pull" | "publish",
  signal: AbortSignal, options: {
    profile?: string; targetDir?: string; includeReview?: boolean; syncBackend?: SyncBackend;
  } = {},
) {
  const binding = bindingFor(deps, project, options.profile, options.targetDir, options.syncBackend);
  const comparison = await compareSync(deps, binding, signal, direction === "pull" ? "pull" : "preview");
  const reviewMetadata = comparison.transport === "git"
    ? { policy: binding.reviewPolicy, atRisk: direction === "publish", coverage: "unsupported" }
    : options.includeReview ? await reviewStatus(comparison.backend, binding, comparison, signal) : undefined;
  const transport = direction === "pull" ? binding.syncBackend : comparison.transport;
  const { changeSetId, expiresAt } = deps.state.createChangeSet({
    projectKey: comparison.info.key, direction, transport, planJson: planJson(comparison),
  });
  const data = { ...describeChanges(comparison), direction, transport, reviewMetadata, changeSetId, expiresAt };
  return formatSuccessResult(
    `**${direction} preview** · ${data.changes.length} changes, ${data.conflicts.length} conflicts. Change set \`${changeSetId}\`.`,
    data,
  );
}

const pullSchema = z.object({
  project: z.string().min(1),
  action: z.enum(["preview", "apply", "materialize"], { errorMap: () => ({ message: "Invalid pull action." }) }).default("preview"),
  changeSetId: z.string().min(1).optional(),
  targetDir: z.string().min(1).optional(),
  profile: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
  syncBackend: z.enum(["web", "git", "local"], { errorMap: () => ({ message: "Invalid backend." }) }).optional(),
}).strict("Unrecognized pull arguments.");

function validatePlan(deps: ToolRuntimeDeps, project: Project, id: string) {
  const plan = deps.state.getChangeSet(id);
  if (!plan || plan.expiresAt <= Date.now()) {
    throw new OverleafMcpError("CHANGESET_EXPIRED", "Preview the changes again before applying.");
  }
  if (plan.projectKey !== projectKey(project) || plan.direction !== "pull" ||
      (plan.transport !== "web" && plan.transport !== "git")) {
    throw new OverleafMcpError("INVALID_ARGS", "Expected a pull preview for this project.");
  }
  if (plan.consumedAt !== undefined) {
    throw new OverleafMcpError("CHANGESET_CONSUMED", "This preview was already applied.");
  }
  return { ...plan, transport: plan.transport };
}

async function pull(deps: ToolRuntimeDeps, project: Project, args: z.infer<typeof pullSchema>, signal: AbortSignal) {
  const { action, profile, targetDir, changeSetId } = args;
  if ((action === "apply") !== !!changeSetId) {
    throw new OverleafMcpError("INVALID_ARGS", "Use changeSetId only with apply, after a pull preview.");
  }
  if (action === "preview") return previewChanges(deps, project, "pull", signal, args);

  const plan = changeSetId ? validatePlan(deps, project, changeSetId) : undefined;
  if (plan && args.syncBackend && plan.transport !== args.syncBackend) {
    throw new OverleafMcpError("INVALID_ARGS", "The pull backend must match its preview.");
  }
  const saved = plan ? JSON.parse(plan.planJson) : undefined;
  const binding = bindingFor(deps, project, profile ?? saved?.profile, targetDir ?? saved?.targetDir,
    plan?.transport ?? args.syncBackend);
  const comparison = await compareSync(deps, binding, signal, "pull");
  const { info, remote, changes } = comparison;
  if (plan && plan.planJson !== planJson(comparison)) {
    throw new OverleafMcpError("STALE_BASE", "Workspace or remote source changed. Preview the pull again.");
  }
  const ignore = createIgnoreMatcher(info.policy);
  if (comparison.recovery.some(op => ignore(op.kind === "create_folder" ? op.path + "/" : op.path))) {
    throw new OverleafMcpError("POLICY_DENIED", "The workspace excludes a path that still needs reconciliation.", {
      nextAction: "Restore the project's include and exclude rules and preview again.",
      details: { operations: comparison.recovery },
    });
  }
  const description = describeChanges(comparison);
  if (description.conflicts.some(c => c.status === "first_association_conflict")) {
    throw new OverleafMcpError("SYNC_CONFLICT", "The destination contains files without a shared baseline.", {
      nextAction: "Reconcile the existing files manually or choose a new empty destination.",
      details: description,
    });
  }
  if (!plan && info.associated && description.changes.length) {
    throw new OverleafMcpError("SYNC_CONFLICT", "This workspace already exists. Preview changes before applying.", {
      nextAction: "Run overleaf_pull with action=preview.", details: description,
    });
  }
  if (signal.aborted) throw new OverleafMcpError("CANCELLED", "Pull cancelled before writing.");
  if (plan) deps.state.consumeChangeSet(plan.changeSetId);
  if (binding.localRoot) {
    await mkdir(info.localRoot, { recursive: true, mode: 0o700 });
    localPath(deps, binding);
  } else {
    await ensureWorkspace(deps.config.homeDir, binding.workspaceId);
  }
  if (!project.binding || binding.localRoot !== project.binding.localRoot || binding.syncBackend !== project.binding.syncBackend) {
    deps.state.saveBinding(binding, { createOnly: !project.binding });
  }

  const result = await applyIncoming(deps.config.homeDir, info.localRoot, changes);
  const applied = new Set(result.applied);
  const verified = changes.filter(c => c.status === "converged" || applied.has(c.path));
  const reconciled = !result.failed.length && !description.conflicts.length
    ? [...new Set(comparison.recovery.map(op => op.publicationId))] : [];
  const data = { ...description, ...result, workspaceId: binding.workspaceId, alias: binding.alias, reconciled };
  try {
    deps.state.recordPull(binding, remote.root, verified.flatMap(c => c.remote ?? []),
      verified.filter(c => !c.remote).map(c => c.path), reconciled, remote.compiler);
  } catch {
    throw new OverleafMcpError("PARTIAL_WRITE", "Could not record the new baseline after pull.", { details: data });
  }
  if (result.failed.length) {
    throw new OverleafMcpError(result.applied.length ? "PARTIAL_WRITE" : result.failed[0].code,
      "Some incoming files could not be applied. Inspect the workspace before retrying.", { details: data });
  }
  return formatSuccessResult(
    `Applied ${result.applied.length} files in \`${info.localRoot}\`. Preserved ${description.conflicts.length} conflicts.`, data,
  );
}

export function registerPull(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool("overleaf_pull", {
    description: "Materialize or reconcile a Web or Git project. Preview before applying. Conflicts stay local.",
    annotations: actionAnnotations,
    inputSchema: pullSchema,
  }, async (args, extra) => {
    try {
      // A first pull can be previewed by bare ID before any binding exists.
      // Recover its pinned origin even if other credentials are now preferred.
      const plan = args.action === "apply" && args.changeSetId ? deps.state.getChangeSet(args.changeSetId) : undefined;
      const pinned = plan?.direction === "pull" && /^[a-f0-9]{24}$/i.test(args.project) &&
        plan.projectKey.endsWith("/project/" + args.project.toLowerCase());
      const project = await projectFor(deps, pinned ? plan.projectKey : args.project, args.profile, args.syncBackend);
      const release = deps.state.acquireProjectLock(project);
      try {
        const progress = buildProgressHandler(extra);
        await progress(0, 1, "Comparing the remote project and workspace");
        const result = await pull(deps, project, args, extra.signal);
        await progress(1, 1, "Pull complete");
        return result;
      } finally {
        release();
      }
    } catch (error) {
      return formatErrorResult(error);
    }
  });
}
