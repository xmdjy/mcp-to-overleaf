import { MAX_OT_DOC_BYTES, MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_BYTES, type Config } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import type { SourceLocation } from "../../latex/synctex.js";
import { assertRemoteOperationAllowed, checkReviewPolicy } from "../../overleaf/policy.js";
import { projectKey } from "../../overleaf/project-resolver.js";
import { publicationError, type PublishInput } from "../../overleaf/publication.js";
import { normalizeWebText, readBlob, storeBlob } from "../../overleaf/snapshot.js";
import type { RemoteBuildContext, SourceEntry, StoredCredential } from "../../overleaf/types.js";
import { assertNoCaseCollisions } from "../../utils/path-guard.js";
import { checkEntityWrite, EntityWriter, parentPath, verifyAsset, type EntityWrite } from "./assets.js";
import { listComments, type CommentOptions } from "./comments.js";
import { compileRemote, syncCode, type RemoteCompileOptions } from "./compile.js";
import { listProjects } from "./projects.js";
import { PublicationConnections } from "./realtime/publication.js";
import { RealtimeConnection, type JoinedDoc } from "./realtime/connection.js";
import { applyDocument, preflightDocument, reviewRanges } from "./realtime/documents.js";
import { buildOtOperation } from "./realtime/ot.js";
import { verifyWebSession } from "./session.js";
import { fetchWebSnapshot, type SnapshotOptions, type WebSnapshot } from "./snapshot.js";
import type { WebTransport } from "./transport.js";

type WebPublish = PublishInput<WebSnapshot>;
type DocumentEdit = { kind: "update_doc"; path: string; text: string; sha256: string };
type Operation = EntityWrite | DocumentEdit;
type Verified = { status: "verified" | "verified_with_concurrent_changes"; entry?: SourceEntry };

function decodeText(bytes: Buffer) {
  if (bytes.length > MAX_OT_DOC_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Document exceeds the OT byte limit.");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new OverleafMcpError("UNSUPPORTED_OT_FORMAT", "Editable documents require valid UTF-8.");
  }
}

function stale(): never {
  throw new OverleafMcpError("STALE_BASE", "Web entity changed since the last reconciliation.");
}

function comparePath(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function checkReview({ binding, state, changeSetId }: WebPublish, path: string, doc: JoinedDoc) {
  const { complete, comments, trackedChanges } = reviewRanges(doc.ranges);
  if (!complete || comments || trackedChanges) {
    state.addWarning(changeSetId, path, "REVIEW_METADATA_AT_RISK");
    checkReviewPolicy(binding.reviewPolicy, true);
  }
}

/** One authenticated origin/profile. Socket lifetimes are scoped to each request. */
export class WebBackend {
  constructor(
    private readonly transport: WebTransport,
    private readonly credential: StoredCredential,
    private readonly config: Pick<Config, "homeDir" | "timeoutSec">,
  ) {}

  session(signal?: AbortSignal) {
    return verifyWebSession(this.transport, this.credential, signal);
  }

  projects(options: Parameters<typeof listProjects>[2] = {}) {
    return listProjects(this.transport, this.credential, options);
  }

  private async bounded<T>(caller: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeout = AbortSignal.timeout(this.config.timeoutSec * 1000);
    const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      const result = await work(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (caller?.aborted) throw new OverleafMcpError("CANCELLED", "Overleaf read cancelled.");
      if (timeout.aborted) throw new OverleafMcpError("TIMEOUT", "Overleaf read timed out.");
      throw error;
    }
  }

  snapshot(projectId: string, options: SnapshotOptions = {}) {
    return this.bounded(options.signal, signal =>
      fetchWebSnapshot(this.transport, this.credential, this.config.homeDir, projectId, { ...options, signal }));
  }

  private async preflight(input: WebPublish, signal: AbortSignal) {
    const { binding, remote, changes, allowAssetOverwrite } = input;
    const connection = await RealtimeConnection.connect(this.transport, this.credential, binding.projectId, signal);
    try {
      const tree = await connection.joinProject();
      if (tree.rootDoc_id !== remote.rootDoc_id || tree.folderIds.size !== remote.folderIds.length ||
          remote.folderIds.some(([path, id]) => tree.folderIds.get(path) !== id)) stale();
      const expected = new Map<string, SourceEntry>();
      const folders = new Map(remote.folderIds);
      const missing = new Set<string>();
      const additions: string[] = [];
      let candidateBytes = remote.uncompressedBytes;
      const assets: EntityWrite[] = [];
      const documents: { priority: number; edit: DocumentEdit }[] = [];
      for (const change of changes) {
        if (change.status !== "outgoing") continue;
        const { path, base, local, remote: previous } = change;
        if (!local) {
          assertRemoteOperationAllowed("delete");
          continue;
        }
        if (previous?.sha256 !== base?.sha256 || previous?.kind !== base?.kind ||
            previous?.docId !== base?.docId || previous?.fileId !== base?.fileId) stale();
        // A Web entity's kind is authoritative, even for unexpected filename extensions.
        const bytes = await readBlob(this.config.homeDir, local.sha256);
        if (!previous) additions.push(path);
        candidateBytes += bytes.length - (previous?.size ?? 0);
        if ((previous ?? local).kind === "file") {
          const upload = { kind: "upload_asset", path, previous, bytes } as const;
          checkEntityWrite(upload, tree, allowAssetOverwrite);
          if (previous) await verifyAsset(this.transport, this.credential, binding.projectId, previous, signal);
          else input.state.addWarning(input.changeSetId, path, "ASSET_UPLOAD_RISK");
          assets.push(upload);
        } else {
          const raw = decodeText(bytes);
          const text = normalizeWebText(raw);
          const hash = text === raw ? local.sha256 : await storeBlob(this.config.homeDir, Buffer.from(text));
          if (previous) {
            const doc = await preflightDocument(connection, tree, previous, text);
            checkReview(input, path, doc);
            expected.set(path, { ...previous, docVersion: doc.version, otType: doc.otType });
          } else {
            checkEntityWrite({ kind: "create_doc", path }, tree);
            // The server chooses the actual OT format on creation. Validate the text
            // now and build the final operation against the verified empty document.
            buildOtOperation("", text);
          }
          // Complete new documents before editing existing ones. Within each
          // group, write references last. The active root always comes last.
          const root = path === binding.defaultRoot || binding.roots.includes(path);
          const references = /\\(?:input|include|subfile|includegraphics|bibliography|addbibresource)\b/.test(text);
          const priority = path === tree.root ? 5 : root ? 4 : (previous ? 2 : 0) + Number(references);
          documents.push({ priority, edit: { kind: "update_doc", path, text, sha256: hash } });
        }
        if (!previous || previous.kind === "file") {
          let parent = parentPath(path);
          while (parent && !tree.folders.includes(parent)) {
            missing.add(parent);
            parent = parentPath(parent);
          }
          if (folders.get(parent) !== tree.folderIds.get(parent) || (parent && !folders.has(parent))) stale();
        }
      }
      if (candidateBytes > MAX_ZIP_UNCOMPRESSED_BYTES ||
          additions.length + missing.size + tree.folders.length + tree.entities.length > MAX_ZIP_ENTRIES) {
        throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Publication exceeds the project size limit.");
      }
      const operations: Operation[] = [];
      // Lexicographic order places every parent before its children.
      for (const path of [...missing].sort()) {
        const folder = { kind: "create_folder", path } as const;
        checkEntityWrite(folder, tree);
        operations.push(folder);
      }
      assertNoCaseCollisions([...tree.folders, ...tree.entities.map(e => e.path), ...missing, ...additions]);
      operations.push(...assets.sort((a, b) => comparePath(a.path, b.path)));
      documents.sort((a, b) => a.priority - b.priority || comparePath(a.edit.path, b.edit.path));
      for (const { edit } of documents) {
        if (!expected.has(edit.path)) {
          operations.push({ kind: "create_doc", path: edit.path });
          if (!edit.text) continue;
        }
        operations.push(edit);
      }
      if (operations.some(op => op.kind === "create_doc")) {
        // Probe the deployment before creating anything. A missing or unknown
        // protocol cannot be discovered safely by creating a test document.
        const sample = remote.entries.find(e => e.docId === tree.rootDoc_id && e.kind === "doc") ??
          remote.entries.find(e => e.kind === "doc");
        const type = sample?.docId && (await connection.joinDoc(sample.docId)).otType;
        if (type !== "sharejs-text-ot" && type !== "history-ot") {
          throw new OverleafMcpError("UNSUPPORTED_OT_FORMAT",
            "Cannot verify a supported document OT format before creating a new document.");
        }
        await storeBlob(this.config.homeDir, Buffer.alloc(0));
      }
      const csrf = operations.some(op => op.kind !== "update_doc") ? (await this.session(signal)).csrfToken : undefined;
      return { operations, expected, folders, csrf };
    } finally {
      connection.close();
    }
  }

  async publish(input: WebPublish): Promise<void> {
    const { binding, state, remote, changeSetId } = input;
    const key = projectKey(binding);
    if (binding.syncBackend !== "web" || remote.projectKey !== key || binding.origin !== this.credential.origin ||
        binding.profile !== this.credential.profile) stale();
    if (state.recoveryOperations(key).length) {
      throw new OverleafMcpError("OUTCOME_UNKNOWN", "Reconcile the previous publication before writing.");
    }
    const { operations, expected, folders, csrf } = await this.bounded(input.signal, signal => this.preflight(input, signal));
    const timeout = AbortSignal.timeout(this.config.timeoutSec * 1000);
    const signal = AbortSignal.any([input.signal, timeout]);
    const sessions = new PublicationConnections(this.transport, this.credential, binding.projectId, signal);
    const writer = new EntityWriter(this.transport, this.credential, binding.projectId, csrf ?? "", folders,
      signal, sessions, input.allowAssetOverwrite);
    const execute = async (op: Operation): Promise<Verified> => {
      signal.throwIfAborted();
      if (op.kind !== "update_doc") {
        const entry = await writer.execute(op);
        // A create is independently recoverable even if its subsequent OT populate fails.
        if (entry?.kind === "doc") expected.set(op.path, entry);
        return { status: "verified", entry };
      }
      const before = expected.get(op.path);
      if (!before) stale();
      const { status, doc } = await applyDocument(this.transport, this.credential, binding.projectId, before, op.text, signal,
        sessions, live => checkReview(input, op.path, live));
      if (status === "verified_with_concurrent_changes") return { status };
      return { status, entry: { path: op.path, kind: "doc", sha256: op.sha256,
        docId: doc.docId, docVersion: doc.version, otType: doc.otType } };
    };

    const { publicationId } = state.createPublication(changeSetId, operations.map(({ path, kind }) => ({ path, kind })));
    try {
      for (const [index, op] of operations.entries()) {
        state.updatePublicationOp(publicationId, index, "in_flight");
        const result = await execute(op).catch(cause => {
          const code = cause instanceof OverleafMcpError ? cause.code
            : timeout.aborted ? "TIMEOUT" : signal.aborted ? "CANCELLED" : "OUTCOME_UNKNOWN";
          const status = code === "OUTCOME_UNKNOWN" ? "unknown" : "failed";
          state.updatePublicationOp(publicationId, index, status, code);
          throw cause;
        });
        // Keep this outside the network failure handler. A failed SQLite transaction
        // must leave the original in-flight intent intact for recovery.
        state.updatePublicationOp(publicationId, index, result.status, undefined, result.entry);
      }
    } catch {
      throw publicationError(state, publicationId);
    } finally {
      sessions.close();
    }
  }

  comments(projectId: string, options: CommentOptions = {}) {
    return this.bounded(options.signal, signal => listComments(this.transport, this.credential, projectId, { ...options, signal }));
  }

  compile(projectId: string, options: RemoteCompileOptions) {
    return compileRemote(this.transport, this.credential, projectId, {
      ...options, signal: options.signal ?? AbortSignal.timeout(this.config.timeoutSec * 1000),
    });
  }

  syncCode(context: RemoteBuildContext, locate: SourceLocation, signal?: AbortSignal) {
    return syncCode(this.transport, this.credential, context, locate, signal);
  }
}
