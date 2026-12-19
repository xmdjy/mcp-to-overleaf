import { OverleafMcpError } from "./errors.js";
import type { Change } from "./reconcile.js";
import type { StateStore } from "./state-store.js";
import type { ProjectBinding, SourceSnapshot } from "./types.js";

export type PublicationStore = Pick<StateStore,
  | "createPublication" | "updatePublicationOp" | "updateGitPublication" | "getPublication"
  | "addWarning" | "listWarnings" | "listPublicationOps" | "getChangeSet" | "recoveryOperations"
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

const assetUploadRisk = "Overleaf uploads always replace matching names. " +
  "A concurrent upload after the absence check can be overwritten. Use collision-resistant versioned filenames.";

export function publicationWarnings(state: PublicationStore, id: string, git: boolean) {
  const records = state.listWarnings(id);
  const reviews = records.filter(r => r.code === "REVIEW_METADATA_AT_RISK").map(r => r.path);
  const assets = records.filter(r => r.code === "ASSET_UPLOAD_RISK").map(r => r.path);
  const warnings: string[] = [];
  if (git || reviews.length) warnings.push("REVIEW_METADATA_AT_RISK");
  if (assets.length) warnings.push("ASSET_UPLOAD_RISK");
  return {
    warnings,
    ...(reviews.length > 0 && { reviewPaths: reviews }),
    ...(assets.length > 0 && { assetUploadRisk: { paths: assets, message: assetUploadRisk } }),
  };
}

export function warningNotice({ warnings }: { warnings: string[] }) {
  return (warnings.includes("REVIEW_METADATA_AT_RISK") ? " Publication can affect comments or tracked changes." : "") +
    (warnings.includes("ASSET_UPLOAD_RISK") ? " " + assetUploadRisk : "");
}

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
  const risks = publicationWarnings(state, changeSetId, transport === "git");
  return new OverleafMcpError(code, message + warningNotice(risks), {
    details: { publicationId, changeSetId, transport, status, operations, ...risks },
    retryable: code === "RATE_LIMITED",
    nextAction: uncertain || partial ? recoveryAdvice : "Inspect the failure and preview a new change set.",
  });
}
