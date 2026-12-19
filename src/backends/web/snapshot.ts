import { MAX_ZIP_BYTES } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { createIgnoreMatcher } from "../../overleaf/policy.js";
import { projectKey } from "../../overleaf/project-resolver.js";
import { createSnapshot, normalizeWebText, readBlob, scanWorkspace, sha256, storeBlob } from "../../overleaf/snapshot.js";
import type { SourceEntry, SourceSnapshot, StoredCredential } from "../../overleaf/types.js";
import { validateProjectRelativePath } from "../../utils/path-guard.js";
import { withStagedZip } from "../local/workspace.js";
import { verifyAsset } from "./assets.js";
import { RealtimeConnection, visibleText } from "./realtime/connection.js";
import { reviewRanges } from "./realtime/documents.js";
import { sessionHeaders } from "./session.js";
import type { WebTransport } from "./transport.js";

export interface SnapshotOptions {
  policy?: Parameters<typeof createIgnoreMatcher>[0];
  verifyPaths?: string[];
  verifyIfPresent?: string[];
  local?: SourceSnapshot;
  reviewOnly?: boolean;
  verifyRoot?: boolean;
  signal?: AbortSignal;
}

export interface WebSnapshot extends SourceSnapshot {
  review: Map<string, ReturnType<typeof reviewRanges>>;
  historyVersion?: string;
  rootDoc_id?: string;
  root?: string;
  compiler?: string;
  folderIds: [string, string][];
  uncompressedBytes: number;
}

function inconsistent(): never {
  throw new OverleafMcpError("STALE_BASE", "Project entities or live text disagree with the downloaded ZIP.", {
    nextAction: "Fetch a fresh snapshot once pending edits have synchronized.",
  });
}

export async function fetchWebSnapshot(
  transport: WebTransport,
  credential: StoredCredential,
  homeDir: string,
  projectId: string,
  options: SnapshotOptions & { signal: AbortSignal },
): Promise<WebSnapshot> {
  const { signal, policy = {} } = options;
  const key = projectKey({ origin: credential.origin, projectId });
  const connection = await RealtimeConnection.connect(transport, credential, projectId, signal);
  try {
    const { entities, rootDoc_id, root, compiler, folderIds } = await connection.joinProject();
    const response = await transport.request({
      origin: credential.origin, headers: sessionHeaders(credential), method: "GET",
      path: `/project/${projectId}/download/zip`, maxBytes: MAX_ZIP_BYTES, signal,
    });
    if (response.status === 404) throw new OverleafMcpError("PROJECT_NOT_FOUND", "Project archive not found.");
    if (response.status !== 200) throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unexpected ZIP response.");
    const historyVersion = response.headers.get("X-History-Version") ?? undefined;
    const effective = root ? { ...policy, roots: [...(policy.roots ?? []), root] } : policy;
    const ignore = createIgnoreMatcher(effective);
    const members = new Map(entities.filter(e => !ignore(e.path)).map(e => [e.path, e]));
    const { staged, uncompressedBytes } = await withStagedZip(homeDir, response.body, async (dir, uncompressedBytes) => ({
      staged: await scanWorkspace(homeDir, dir, key, effective), uncompressedBytes,
    }));
    if (members.size !== staged.entries.length) inconsistent();
    const verify = new Set(options.verifyPaths?.map(validateProjectRelativePath));
    const uncertain = new Set(options.verifyIfPresent?.map(validateProjectRelativePath));
    const local = new Map(options.local?.entries.map(entry => [entry.path, entry.webTextSha256 ?? entry.sha256]));
    const review: WebSnapshot["review"] = new Map();
    if (options.verifyRoot && root && members.has(root)) verify.add(root);
    const entries: SourceEntry[] = [];
    for (const file of staged.entries) {
      signal.throwIfAborted();
      const entity = members.get(file.path);
      if (!entity) inconsistent();
      const { webTextSha256, ...source } = file;
      const entry: SourceEntry = { ...source, ...entity };
      if (entity.kind === "doc" && webTextSha256) {
        const canonical = Buffer.from(normalizeWebText((await readBlob(homeDir, file.sha256)).toString()));
        entry.sha256 = await storeBlob(homeDir, canonical);
        entry.size = canonical.length;
      }
      const modified = !!options.local && local.get(file.path) !== entry.sha256;
      const pin = entity.kind === "doc" && (verify.delete(file.path) || uncertain.has(file.path) ||
        (modified && !options.reviewOnly && local.has(file.path)));
      if (entity.kind === "doc" && (pin || modified)) {
        const doc = await connection.joinDoc(entity.docId);
        // History OT anchors index the raw string. The ZIP contains only visible text.
        if (sha256(visibleText(doc)) !== entry.sha256) inconsistent();
        review.set(file.path, reviewRanges(doc.ranges));
        if (pin) {
          entry.docVersion = doc.version;
          entry.otType = doc.otType;
        }
      } else if (entity.kind === "file" && uncertain.has(file.path)) {
        // An upload may have reached the server before its reply was lost.
        // Reconcile only when the live entity and the exported bytes agree.
        await verifyAsset(transport, credential, projectId, entry, signal);
      }
      entries.push(entry);
    }
    if (verify.size) throw new OverleafMcpError("INVALID_PATH", "Verification requires a managed document path.");
    return {
      ...createSnapshot(key, "web", entries), rootDoc_id, root, compiler, historyVersion, uncompressedBytes, review,
      folderIds: [...folderIds].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    };
  } finally {
    connection.close();
  }
}
