import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { OverleafMcpError } from "../overleaf/errors.js";
import { assertRemoteOperationAllowed } from "../overleaf/policy.js";
import { projectKey } from "../overleaf/project-resolver.js";
import { publicationError, publicationWarnings, recoveryAdvice, warningNotice } from "../overleaf/publication.js";
import { replacedEntity } from "../overleaf/reconcile.js";
import type { ChangeSetRecord } from "../overleaf/types.js";
import { compareSync, projectFor, type Project } from "./project.js";
import { scopedComparison } from "./diff.js";
import { planJson } from "./pull.js";
import { actionAnnotations, formatErrorResult, formatSuccessResult, type ToolRuntimeDeps } from "./shared.js";
import { formatPublishOpsMarkdown } from "./format.js";

const publishSchema = z.object({
  project: z.string().min(1),
  changeSetId: z.string().min(1),
  commitMessage: z.string().trim().min(1).refine(s => !s.includes("\0"), "Invalid commit message.").optional(),
  allowAssetOverwrite: z.boolean().optional(),
}).strict("Unrecognized publish arguments.");

// Use the same durable result for the original caller and for retries, even
// after a restart, credential removal, backend switch or preview expiration.
function recordedResult({ state }: ToolRuntimeDeps, plan: ChangeSetRecord) {
  const { publicationId, changeSetId, transport } = plan;
  const publication = publicationId && state.getPublication(publicationId);
  if (!publication || publication.changeSetId !== changeSetId || publication.projectKey !== plan.projectKey) {
    throw new OverleafMcpError("CHANGESET_CONSUMED", "No replay is allowed for a consumed change set.");
  }
  const { status } = publication;
  if (status !== "verified" && status !== "verified_with_concurrent_changes") {
    throw publicationError(state, publication.publicationId);
  }
  const operations = state.listPublicationOps(publication.publicationId);
  const concurrent = status === "verified_with_concurrent_changes";
  const risks = publicationWarnings(state, changeSetId, transport === "git");
  const notice = (concurrent ? " Concurrent edits preserved. " + recoveryAdvice : "") + warningNotice(risks);
  return formatSuccessResult(
    `Verified ${operations.length} operations via ${transport}.${notice}`,
    {
      publicationId, changeSetId, transport, status, operations, requiresPull: concurrent,
      ...risks,
    },
    { markdown: formatPublishOpsMarkdown(operations) },
  );
}

async function publish(
  deps: ToolRuntimeDeps, project: Project, args: z.infer<typeof publishSchema>, signal: AbortSignal,
) {
  const { state } = deps;
  const { changeSetId, commitMessage, allowAssetOverwrite } = args;
  const plan = state.getChangeSet(changeSetId);
  if (!plan || (plan.consumedAt === undefined && plan.expiresAt <= Date.now())) {
    throw new OverleafMcpError("CHANGESET_EXPIRED", "Preview the publication again with overleaf_inspect.");
  }
  if (plan.projectKey !== projectKey(project) || plan.direction !== "publish" ||
      (plan.transport !== "web-ot" && plan.transport !== "git")) {
    throw new OverleafMcpError("INVALID_ARGS", "Expected a publish preview for this project.");
  }
  if (plan.consumedAt !== undefined) return recordedResult(deps, plan);
  const binding = project.binding && state.getBinding(project.binding.alias);
  const expectedBackend = plan.transport === "git" ? "git" : "web";
  if (!binding || projectKey(binding) !== plan.projectKey || binding.syncBackend !== expectedBackend) {
    throw new OverleafMcpError("STALE_BASE", "The binding does not match the previewed transport.", {
      nextAction: recoveryAdvice,
    });
  }
  const recovery = state.recoveryOperations(plan.projectKey);
  if (recovery.length) {
    const uncertain = recovery.some(op => op.status !== "verified_with_concurrent_changes");
    throw new OverleafMcpError(uncertain ? "OUTCOME_UNKNOWN" : "SYNC_CONFLICT",
      "An earlier publication needs reconciliation.", { nextAction: recoveryAdvice, details: { operations: recovery } });
  }

  const { scope } = JSON.parse(plan.planJson);
  const comparison = scopedComparison(await compareSync(deps, binding, signal, "publish"), "publish", scope ?? undefined);
  if (comparison.transport !== plan.transport || planJson(comparison) !== plan.planJson) {
    throw new OverleafMcpError("STALE_BASE", "The workspace, baseline or remote changed. Preview again.");
  }
  const { changes, info } = comparison;
  const replaced = changes.filter(c => c.status === "conflict" && replacedEntity(c));
  if (replaced.length) {
    throw new OverleafMcpError("STALE_BASE", "An edited path now refers to a different Web entity.", {
      details: { paths: replaced.map(c => c.path) },
      nextAction: "Back up your edits, reconcile the new entity with overleaf_pull, then reapply your edits and preview again.",
    });
  }
  if (!info.associated || changes.some(c => c.status === "conflict" || c.status === "first_association_conflict")) {
    throw new OverleafMcpError("SYNC_CONFLICT", "Resolve conflicts and reconcile before publishing.", {
      nextAction: recoveryAdvice,
    });
  }
  const outgoing = changes.filter(c => c.status === "outgoing");
  if (!outgoing.length) throw new OverleafMcpError("INVALID_ARGS", "No outgoing edits to publish.");
  if (outgoing.some(c => !c.local)) assertRemoteOperationAllowed("delete");
  if (signal.aborted) throw new OverleafMcpError("CANCELLED", "Publication cancelled before writing.");

  const input = { state, binding, changeSetId, changes, signal };
  try {
    if (comparison.transport === "git") {
      await comparison.backend.publish({ ...input, remote: comparison.remote, commitMessage });
    } else {
      await comparison.backend.publish({ ...input, remote: comparison.remote, allowAssetOverwrite });
    }
  } catch (error) {
    // Preflight errors leave the preview usable. After consumption the journal
    // is authoritative, including a crash between network and SQLite writes.
    const current = state.getChangeSet(changeSetId);
    if (!current?.publicationId) throw error;
    return recordedResult(deps, current);
  }
  return recordedResult(deps, state.getChangeSet(changeSetId)!);
}

export function registerPublish(server: McpServer, deps: ToolRuntimeDeps) {
  server.registerTool("overleaf_publish", {
    description: "Publish a reviewed overleaf_inspect diff via its pinned transport. Reusing a consumed ID returns its ledger.",
    annotations: { ...actionAnnotations, destructiveHint: true },
    inputSchema: publishSchema,
  }, async (args, extra) => {
    try {
      const project = await projectFor(deps, args.project);
      const release = deps.state.acquireProjectLock(project);
      try {
        return await publish(deps, project, args, extra.signal);
      } finally {
        release();
      }
    } catch (error) {
      return formatErrorResult(error);
    }
  });
}
