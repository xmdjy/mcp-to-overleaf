import { mkdir } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_HTTP_JSON_BYTES } from "../config.js";
import { ensureWorkspace } from "../backends/local/workspace.js";
import { publicationWarnings, warningNotice } from "../overleaf/publication.js";
import { OverleafMcpError } from "../overleaf/errors.js";
import { createIgnoreMatcher } from "../overleaf/policy.js";
import { projectKey } from "../overleaf/project-resolver.js";
import { applyIncoming } from "../overleaf/reconcile.js";
import { sha256 } from "../overleaf/snapshot.js";
import type { ProjectBinding, SyncBackend } from "../overleaf/types.js";
import { validateProjectRelativePath } from "../utils/path-guard.js";
import { changeAction, diffMarkdown, inScope, scopedComparison, type ScopedComparison } from "./diff.js";
import { bindingFor, compareSync, localPath, projectFor, type Project } from "./project.js";
import { actionAnnotations, buildProgressHandler, formatErrorResult, formatSuccessResult, type ToolRuntimeDeps } from "./shared.js";
import { formatPullPathsMarkdown } from "./format.js";

function describeChanges({ changes, info, local, remote, recovery, scope, foldersToCreate }: ScopedComparison) {
  const differences = changes.filter(c => c.status !== "converged").map(c => ({
    path: c.path, status: c.status, kind: (c.remote ?? c.local ?? c.base)?.kind,
    baseHash: c.base?.sha256, remoteHash: c.remote?.sha256,
    localHash: remote.backend === "web" && (c.remote ?? c.base ?? c.local)?.kind === "doc"
      ? c.local?.webTextSha256 ?? c.local?.sha256 : c.local?.sha256,
    docId: c.remote?.docId, docVersion: c.remote?.docVersion, fileId: c.remote?.fileId,
    action: changeAction(c), localSize: c.local?.size, remoteSize: c.remote?.size,
  }));
  return {
    scope, backend: remote.backend, localRoot: info.localRoot, root: remote.root,
    snapshotId: remote.snapshotId, localSnapshotId: local.snapshotId,
    ...("gitCommit" in remote
      ? { gitCommit: remote.gitCommit, branch: remote.branch }
      : { historyVersion: remote.historyVersion }),
    ...(recovery.length && { recovery }),
    ...(foldersToCreate.length && { foldersToCreate }),
    changes: differences,
    conflicts: differences.filter(c => c.status === "conflict" || c.status === "first_association_conflict")
      .map(c => ({ ...c })),
  };
}

// Persist only deterministic metadata. Include converged paths, entity IDs and the destination
// so neither a rebind nor a remote replacement with identical bytes can reuse an old preview.
export function planJson(comparison: ScopedComparison) {
  const { info, local, remote, recovery } = comparison;
  const revision = "gitCommit" in remote ? [remote.gitCommit, remote.branch]
    : [remote.compiler, remote.historyVersion, remote.rootDoc_id, remote.folderIds];
  return JSON.stringify({
    scope: comparison.scope ?? null,
    foldersToCreate: comparison.foldersToCreate,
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

function reviewStatus(project: ProjectBinding, comparison: ScopedComparison, direction: "pull" | "publish") {
  const policy = project.reviewPolicy;
  if (comparison.transport === "git") {
    return { policy, atRisk: direction === "publish", coverage: "unsupported", paths: [], unknown: [] };
  }
  const comments: string[] = [], trackedChanges: string[] = [], paths: string[] = [];
  const unknown: string[] = [];
  for (const change of comparison.changes) {
    if (change.status === "converged" || change.remote?.kind !== "doc") continue;
    const ranges = comparison.remote.review.get(change.path);
    if (!ranges?.complete) unknown.push(change.path);
    if (ranges?.comments) comments.push(change.path);
    if (ranges?.trackedChanges) trackedChanges.push(change.path);
    if (ranges?.comments || ranges?.trackedChanges) paths.push(change.path);
  }
  return { policy, paths, comments, trackedChanges, unknown, coverage: unknown.length ? "partial" : "complete",
    atRisk: paths.length ? true : unknown.length ? null : false };
}

export async function previewChanges(
  deps: ToolRuntimeDeps, project: Project, direction: "pull" | "publish",
  signal: AbortSignal, options: {
    profile?: string; targetDir?: string; syncBackend?: SyncBackend; path?: string;
  } = {},
) {
  const scope = options.path && validateProjectRelativePath(options.path.replace(/[\\/]$/, ""));
  const binding = bindingFor(deps, project, options.profile, options.targetDir, options.syncBackend);
  const comparison = scopedComparison(
    await compareSync(deps, binding, signal, direction === "pull" ? "pull" : "preview", true), direction, scope);
  const markdown = await diffMarkdown(deps.config.homeDir, comparison, direction, signal);
  const reviewMetadata = reviewStatus(binding, comparison, direction);
  const transport = direction === "pull" ? binding.syncBackend : comparison.transport;
  const { changeSetId, expiresAt } = deps.state.createChangeSet({
    projectKey: comparison.info.key, direction, transport, planJson: planJson(comparison),
  });
  for (const path of [...reviewMetadata.paths, ...reviewMetadata.unknown]) {
    deps.state.addWarning(changeSetId, path, "REVIEW_METADATA_AT_RISK");
  }
  if (transport === "web-ot") {
    for (const change of comparison.changes) {
      if (change.status === "outgoing" && !change.remote && change.local?.kind === "file") {
        deps.state.addWarning(changeSetId, change.path, "ASSET_UPLOAD_RISK");
      }
    }
  }
  const risks = publicationWarnings(deps.state, changeSetId, transport === "git" && direction === "publish");
  const data = { ...describeChanges(comparison), pullRecovery: project.pullRecovery,
    direction, transport, reviewMetadata, changeSetId, expiresAt, ...risks, untrusted: true };
  const result = formatSuccessResult(
    `**${direction} preview** · ${data.changes.length} changes, ${data.conflicts.length} conflicts. Change set \`${changeSetId}\`.${warningNotice(risks)}`,
    data, { markdown },
  );
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_HTTP_JSON_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "The complete preview is too large. Select a narrower path.");
  }
  return result;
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
  const comparison = scopedComparison(await compareSync(deps, binding, signal, "pull"), "pull", saved?.scope ?? undefined);
  const { info, remote, changes } = comparison;
  if (plan && plan.planJson !== planJson(comparison)) {
    throw new OverleafMcpError("STALE_BASE", "Workspace or remote source changed. Preview the pull again.");
  }
  if (comparison.scope && !changes.length) {
    throw new OverleafMcpError("INVALID_ARGS", "The preview path does not match any managed files.");
  }
  const ignore = createIgnoreMatcher(info.policy);
  if (comparison.recovery.some(op => ignore(op.kind === "create_folder" ? op.path + "/" : op.path))) {
    throw new OverleafMcpError("POLICY_DENIED", "The workspace excludes a path that still needs reconciliation.", {
      nextAction: "Restore the project's include and exclude rules and preview again.",
      details: { operations: comparison.recovery },
    });
  }
  const description = { ...describeChanges(comparison), pullRecovery: project.pullRecovery };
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
  } else {
    await ensureWorkspace(deps.config.homeDir, binding.workspaceId);
  }
  localPath(deps, binding);
  deps.state.assertWorkspaceAvailable(binding);
  if (!project.binding || binding.localRoot !== project.binding.localRoot || binding.syncBackend !== project.binding.syncBackend) {
    deps.state.saveBinding(binding, { createOnly: !project.binding });
  }

  const result = await applyIncoming(deps.config.homeDir, info.localRoot, changes, signal, {
    state: deps.state, binding, remoteRoot: remote.root, remoteCompiler: remote.compiler,
  });
  // Applied paths already committed independently, even across an interruption.
  const verified = changes.filter(c => c.status === "converged");
  // Recovery is recorded for a whole publication, never a subset of its operations.
  const covered = comparison.recovery.every(op => inScope(op.path, comparison.scope));
  const reconciled = covered && !result.cancelled && !result.failed.length && !description.conflicts.length
    ? [...new Set(comparison.recovery.map(op => op.publicationId))] : [];
  const data = { ...description, ...result, pullRecovery: project.pullRecovery, workspaceId: binding.workspaceId, alias: binding.alias, reconciled };
  try {
    deps.state.recordPull(binding, remote.root, verified.flatMap(c => c.remote ?? []),
      verified.filter(c => !c.remote).map(c => c.path), reconciled, remote.compiler);
  } catch {
    throw new OverleafMcpError("PARTIAL_WRITE", "Could not record the new baseline after pull.", {
      details: { ...data, partial: true, reconciled: [] },
    });
  }
  if (result.failed.length) {
    const partial = result.applied.length > 0 || result.failed.some(f => f.code === "PARTIAL_WRITE");
    throw new OverleafMcpError(partial ? "PARTIAL_WRITE" : result.failed[0].code,
      "Some incoming files could not be applied. Inspect the workspace and any recovery paths before retrying.",
      { details: data });
  }
  if (result.cancelled) {
    throw new OverleafMcpError(result.applied.length ? "PARTIAL_WRITE" : "CANCELLED",
      "Pull cancelled at a file boundary. Completed files and their baselines were saved.", { details: data });
  }
  return formatSuccessResult(
    `Applied ${result.applied.length} files in \`${info.localRoot}\`. Preserved ${description.conflicts.length} conflicts.`,
    data,
    { markdown: formatPullPathsMarkdown(result.applied, description.conflicts) },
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
