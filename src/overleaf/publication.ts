import { OverleafMcpError } from "./errors.js";
import type { Change } from "./reconcile.js";
import type { StateStore } from "./state-store.js";
import type { ProjectBinding, SourceSnapshot } from "./types.js";

export type PublicationStore = Pick<StateStore,
  | "createPublication" | "updatePublicationOp" | "updateGitPublication" | "getPublication"
  | "listPublicationOps" | "getChangeSet" | "recoveryOperations"
>;

/** Caller holds the project lock and has matched the entire preview against fresh snapshots. */
export interface PublishInput<T extends SourceSnapshot> {
  binding: ProjectBinding;
  remote: T;
  changes: Change[];
  state: PublicationStore;
  changeSetId: string;
  signal: AbortSignal;
  commitMessage?: string;
  allowAssetOverwrite?: boolean;
}

export const recoveryAdvice = "Preview and apply overleaf_pull to reconcile the workspace before publishing again.";

/** The ledger is authoritative even when a process stopped before recording a terminal state. */
export function publicationError(state: PublicationStore, publicationId: string): OverleafMcpError {
  const publication = state.getPublication(publicationId);
  if (!publication) return new OverleafMcpError("OUTCOME_UNKNOWN", "Publication journal unavailable.", {
    nextAction: recoveryAdvice, details: { publicationId },
  });
  const { changeSetId, status } = publication;
  const transport = state.getChangeSet(changeSetId)?.transport;
  const operations = state.listPublicationOps(publicationId);
  const partial = operations.some(op => op.status === "verified" || op.status === "verified_with_concurrent_changes");
  const uncertain = operations.some(op => op.status === "unknown" || op.status === "in_flight");
  const failure = operations.find(op => op.status === "failed");
  const code = partial ? "PARTIAL_WRITE" : uncertain ? "OUTCOME_UNKNOWN" : failure?.errorCode ?? "CHANGESET_CONSUMED";
  const message = partial ? "Only part of the publication was verified. Inspect the operation ledger."
    : uncertain ? "The remote outcome could not be confirmed." : "Publication did not complete.";
  return new OverleafMcpError(code, message, {
    details: { publicationId, changeSetId, transport, status, operations },
    nextAction: uncertain || partial ? recoveryAdvice : "Inspect the failure and preview a new change set.",
  });
}
