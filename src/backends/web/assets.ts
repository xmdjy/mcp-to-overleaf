import { posix } from "node:path";
import { MAX_ASSET_BYTES } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { sha256 } from "../../overleaf/snapshot.js";
import type { SourceEntry, StoredCredential } from "../../overleaf/types.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "../../utils/path-guard.js";
import { RealtimeConnection, type ProjectTree } from "./realtime/connection.js";
import { sessionHeaders } from "./session.js";
import type { WebRequest, WebTransport } from "./transport.js";

export type EntityWrite =
  | { kind: "create_folder" | "create_doc"; path: string }
  | { kind: "upload_asset"; path: string; previous?: SourceEntry; bytes: Buffer };

export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function stale(): never {
  throw new OverleafMcpError("STALE_BASE", "Remote path, entity or parent folder changed since preview.");
}

function unknown(): never {
  throw new OverleafMcpError("OUTCOME_UNKNOWN", "Could not verify the Web mutation. Reconcile before publishing again.");
}

/** Run for the whole plan, then again against a fresh tree immediately before each POST. */
export function checkEntityWrite(op: EntityWrite, tree: ProjectTree, allowAssetOverwrite?: boolean) {
  const path = validateProjectRelativePath(op.path);
  const name = posix.basename(path);
  if (path !== op.path || name.trim() !== name || name.length > (op.kind === "upload_asset" ? 150 : 149)) {
    throw new OverleafMcpError("INVALID_PATH", "Invalid Overleaf entity name.");
  }
  const existing = tree.entities.find(e => e.path === path);
  if (op.kind === "upload_asset" && (existing?.kind === "doc" || op.previous?.kind === "doc")) {
    throw new OverleafMcpError("POLICY_DENIED", "Editable documents cannot be replaced by upload.");
  }
  if (op.kind === "upload_asset" && op.previous) {
    if (existing?.kind !== "file" || existing.fileId !== op.previous.fileId) stale();
    if (allowAssetOverwrite !== true) {
      const ext = posix.extname(path);
      const versioned = path.slice(0, path.length - ext.length) + "-v2" + ext;
      throw new OverleafMcpError("POLICY_DENIED", "Existing binary asset replacement requires explicit consent.", {
        nextAction: `Use a new versioned filename such as ${versioned}, or set allowAssetOverwrite to true.`,
      });
    }
  } else {
    if (existing || tree.folders.includes(path)) stale();
  }
}

export async function verifyAsset(
  transport: WebTransport, credential: StoredCredential, projectId: string, entry: SourceEntry, signal: AbortSignal,
) {
  if (entry.kind !== "file" || !entry.fileId || !/^[\w-]{1,128}$/.test(entry.fileId)) stale();
  const response = await transport.request({
    origin: credential.origin, method: "GET", path: `/project/${projectId}/file/${entry.fileId}`,
    headers: sessionHeaders(credential), maxBytes: MAX_ASSET_BYTES, signal, rejectRedirects: true,
  });
  if (response.status !== 200 || sha256(response.body) !== entry.sha256) stale();
}

export class EntityWriter {
  constructor(
    private readonly transport: WebTransport,
    private readonly credential: StoredCredential,
    private readonly projectId: string,
    private readonly csrfToken: string,
    private readonly folders: Map<string, string>,
    private readonly signal: AbortSignal,
    private readonly allowAssetOverwrite?: boolean,
  ) {}

  // Upload is an unconditional upsert. Check both identity and contents at the last possible point.
  private async checkTarget(op: EntityWrite, parent: string) {
    const conn = await RealtimeConnection.connect(this.transport, this.credential, this.projectId, this.signal);
    try {
      const tree = await conn.joinProject();
      checkEntityWrite(op, tree, this.allowAssetOverwrite);
      if (tree.folderIds.get(parent) !== this.folders.get(parent) || (parent && !this.folders.has(parent))) stale();
      if (op.kind === "upload_asset" && op.previous) {
        await verifyAsset(this.transport, this.credential, this.projectId, op.previous, this.signal);
      } else {
        assertNoCaseCollisions([...tree.folders, ...tree.entities.map(e => e.path), op.path]);
      }
    } finally {
      conn.close();
    }
  }

  private async post(op: EntityWrite, parentId?: string): Promise<string> {
    const name = posix.basename(op.path);
    const { origin } = this.credential;
    const headers: Record<string, string> = {
      ...sessionHeaders(this.credential), "X-CSRF-Token": this.csrfToken, Origin: origin,
    };
    const request: WebRequest = {
      origin, headers, method: "POST", path: `/project/${this.projectId}/`, signal: this.signal, rejectRedirects: true,
    };
    if (op.kind === "upload_asset") {
      request.path += "upload" + (parentId ? "?folder_id=" + encodeURIComponent(parentId) : "");
      const form = new FormData();
      form.set("name", name);
      form.set("qqfile", new Blob([new Uint8Array(op.bytes)], { type: "application/octet-stream" }), name);
      request.body = form;
    } else {
      request.path += op.kind === "create_folder" ? "folder" : "doc";
      headers["Content-Type"] = "application/json";
      request.body = JSON.stringify({ name, parent_folder_id: parentId });
    }

    const response = await this.transport.request(request).catch(error => {
      if (error instanceof OverleafMcpError &&
          ["AUTH_EXPIRED", "ACCESS_DENIED", "RATE_LIMITED", "CHALLENGE_REQUIRED"].includes(error.code)) throw error;
      unknown();
    });
    if (response.status === 409) stale();
    if ([400, 404, 413, 422].includes(response.status)) {
      throw new OverleafMcpError("INVALID_ARGS", "Overleaf rejected the file or folder.");
    }
    if (response.status < 200 || response.status >= 300) unknown();
    try {
      const data = JSON.parse(response.body.toString());
      if (op.kind === "upload_asset" && (!data.success || data.entity_type !== "file")) unknown();
      const id = op.kind === "upload_asset" ? data.entity_id : data._id ?? data.id;
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) unknown();
      return id;
    } catch {
      unknown();
    }
  }

  async execute(op: EntityWrite): Promise<SourceEntry | undefined> {
    const { kind, path } = op;
    const parent = parentPath(path);
    await this.checkTarget(op, parent);
    this.signal.throwIfAborted();
    const id = await this.post(op, this.folders.get(parent));

    // A 2xx alone cannot establish that the intended entity exists under the expected path.
    try {
      const conn = await RealtimeConnection.connect(this.transport, this.credential, this.projectId, this.signal);
      try {
        const tree = await conn.joinProject();
        if (kind === "create_folder") {
          if (tree.folderIds.get(path) !== id) unknown();
          this.folders.set(path, id);
          return;
        }
        const entity = tree.entities.find(e => e.path === path);
        if (kind === "upload_asset") {
          if (entity?.kind !== "file" || entity.fileId !== id) unknown();
          const entry = { ...entity, sha256: sha256(op.bytes) };
          await verifyAsset(this.transport, this.credential, this.projectId, entry, this.signal);
          return entry;
        }
        if (entity?.kind !== "doc" || entity.docId !== id) unknown();
        const doc = await conn.joinDoc(id);
        if (doc.text !== "") unknown();
        return { ...entity, sha256: sha256(""), docVersion: doc.version, otType: doc.otType };
      } finally {
        conn.close();
      }
    } catch {
      unknown();
    }
  }
}
