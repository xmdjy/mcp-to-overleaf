import { OverleafMcpError } from "../../../overleaf/errors.js";
import { sha256 } from "../../../overleaf/snapshot.js";
import type { SourceEntry, StoredCredential } from "../../../overleaf/types.js";
import type { WebTransport } from "../transport.js";
import { RealtimeConnection, UpdateRejected, type JoinedDoc, type ProjectTree } from "./connection.js";
import { buildOtOperation, normalizeWebText, replacement } from "./ot.js";
import { PublicationConnections } from "./publication.js";

export function reviewRanges(ranges: unknown) {
  const data = ranges && typeof ranges === "object" && !Array.isArray(ranges)
    ? ranges as { comments?: unknown; changes?: unknown } : undefined;
  const comments = data?.comments, changes = data?.changes;
  return {
    comments: Array.isArray(comments) && comments.length > 0,
    trackedChanges: Array.isArray(changes) && changes.length > 0,
    complete: !!data && (comments === undefined || Array.isArray(comments)) &&
      (changes === undefined || Array.isArray(changes)),
  };
}

function stale(): never {
  throw new OverleafMcpError("STALE_BASE", "The live document no longer matches the preview.");
}

function uncertain(): never {
  throw new OverleafMcpError("OUTCOME_UNKNOWN", "Could not establish the result of the transmitted document edit.", {
    nextAction: "Pull and reconcile the project before publishing again.",
  });
}

function documentId(tree: ProjectTree, expected: SourceEntry) {
  const entity = tree.entities.find(e => e.path === expected.path);
  if (expected.kind !== "doc" || entity?.kind !== "doc" || entity.docId !== expected.docId) stale();
  return entity.docId;
}

function requireTextFormat({ otType, ranges }: JoinedDoc) {
  if (otType === "sharejs-text-ot") return;
  // History OT raw content may include tracked deletions filtered from
  // the source export. Only plain text scans are verified here.
  if (otType === "history-ot" && ranges && typeof ranges === "object" &&
      "changes" in ranges && Array.isArray(ranges.changes) && !ranges.changes.length) return;
  throw new OverleafMcpError("UNSUPPORTED_OT_FORMAT", "Expected ShareJS text or History OT without tracked ranges.");
}

async function prepare(
  connection: RealtimeConnection, tree: ProjectTree, expected: SourceEntry, after: string,
) {
  const doc = await connection.joinDoc(documentId(tree, expected));
  requireTextFormat(doc);
  if (doc.docId !== expected.docId || (expected.docVersion !== undefined && expected.docVersion !== doc.version) ||
      (expected.otType !== undefined && expected.otType !== doc.otType) || sha256(doc.text) !== expected.sha256) stale();
  return { doc, operation: buildOtOperation(doc.text, after, doc.otType) };
}

export async function preflightDocument(
  connection: RealtimeConnection, tree: ProjectTree, expected: SourceEntry, after: string,
): Promise<JoinedDoc> {
  return (await prepare(connection, tree, expected, after)).doc;
}

// Both spans below are in the intended result's coordinate system. Require
// the changed text and its position relative to a retained prefix or suffix.
// A match elsewhere in the file is insufficient, as is an ambiguous deletion.
function disjointEdit(before: string, after: string, observed: string) {
  if (before === observed) return false;
  const ours = replacement(before, after);
  // The old text next to the new text can also be a failed replacement.
  if (ours.oldEnd > ours.start && observed.includes(before)) return false;
  const other = replacement(after, observed);
  if (other.oldEnd < ours.start || other.start > ours.newEnd) return true;
  if (ours.start === ours.newEnd) return false;
  const removed = before.slice(ours.start, ours.oldEnd);
  if (other.oldEnd === ours.start) {
    return !removed || !observed.slice(0, other.newEnd).endsWith(removed);
  }
  if (other.start === ours.newEnd) {
    return !removed || !observed.startsWith(removed, other.start);
  }
  return false;
}

export async function applyDocument(
  transport: WebTransport, credential: StoredCredential, projectId: string, expected: SourceEntry,
  after: string, signal: AbortSignal,
  sessions?: PublicationConnections, checkReview?: (doc: JoinedDoc) => void,
): Promise<{ status: "verified" | "verified_with_concurrent_changes"; doc: JoinedDoc }> {
  if (expected.docVersion === undefined) stale();
  after = normalizeWebText(after);
  const batch = sessions ?? new PublicationConnections(transport, credential, projectId, signal);
  try {
    const { connection: writer, tree } = await batch.writing();
    const { doc: before, operation } = await prepare(writer, tree, expected, after);
    writer.assertHealthy();
    if (writer.treeChanged) stale();
    if (!operation.length) return { status: "verified", doc: before };
    checkReview?.(before);

    // Once transmitted, only a rejection correlated to our request is definitive.
    let reader: RealtimeConnection | undefined;
    try {
      const version = await writer.applyOtUpdate(before, operation, after);
      const readback = await batch.readback();
      reader = readback.connection;
      reader.startReadback();
      const doc = await reader.joinDoc(documentId(readback.tree, expected));
      writer.assertHealthy();
      reader.assertHealthy();
      requireTextFormat(doc);
      if (writer.treeChanged || reader.treeChanged || doc.docId !== before.docId ||
          doc.otType !== before.otType || doc.version <= version) uncertain();
      if (doc.text === after) return { status: "verified", doc };
      if (doc.version > before.version + 1 && disjointEdit(before.text, after, doc.text)) {
        return { status: "verified_with_concurrent_changes", doc };
      }
      return uncertain();
    } catch (error) {
      if (error instanceof UpdateRejected) throw error;
      return uncertain();
    } finally {
      reader?.finishUpdate();
      writer.finishUpdate();
    }
  } finally {
    if (!sessions) batch.close();
  }
}
