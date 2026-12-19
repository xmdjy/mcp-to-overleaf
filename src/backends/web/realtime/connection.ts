import { createHash } from "node:crypto";
import type WebSocket from "ws";
import { MAX_HTTP_JSON_BYTES, MAX_OT_DOC_BYTES, MAX_ZIP_ENTRIES } from "../../../config.js";
import { OverleafMcpError } from "../../../overleaf/errors.js";
import { canonicalIdentity } from "../../../overleaf/project-resolver.js";
import type { StoredCredential } from "../../../overleaf/types.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "../../../utils/path-guard.js";
import { sessionHeaders } from "../session.js";
import type { WebTransport } from "../transport.js";
import type { OtOperation } from "./ot.js";
import { decodePacket, encodePacket, type Framing, type Packet } from "./packets.js";

export type Entity = { path: string; kind: "doc"; docId: string } | { path: string; kind: "file"; fileId: string };
export interface ProjectTree {
  rootDoc_id?: string;
  root?: string;
  compiler?: string;
  entities: Entity[];
  folders: string[];
  folderIds: Map<string, string>;
}

export interface JoinedDoc {
  docId: string;
  version: number;
  otType?: string;
  text: string;
  ranges: unknown;
}

function invalid(): never {
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unexpected Overleaf realtime response.");
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid();
  return input as Record<string, unknown>;
}

function items(input: unknown): unknown[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) invalid();
  return input;
}

function identifier(input: unknown): string {
  if (typeof input !== "string" || !/^[\w-]{1,128}$/.test(input)) invalid();
  return input;
}

function projectTree(projectId: string, payload: unknown): ProjectTree {
  const object = record(payload);
  const project = record(object.project ?? object);
  const id = project._id ?? project.id;
  if (id !== undefined && id !== projectId) invalid();
  const root = project.rootFolder;
  if (Array.isArray(root) && root.length !== 1) invalid();
  const folders: string[] = [], entities: Entity[] = [];
  const folderIds = new Map<string, string>();
  const queue = [{ prefix: "", folder: record(Array.isArray(root) ? root[0] : root) }];
  const ids = new Set<string>();
  let remaining = MAX_HTTP_JSON_BYTES;
  for (const { prefix, folder } of queue) {
    if (!("docs" in folder || "fileRefs" in folder || "folders" in folder)) invalid();
    const folderId = folder._id ?? folder.id;
    if (folderId != null) {
      const id = identifier(folderId);
      if (ids.has(id)) invalid();
      ids.add(id);
      folderIds.set(prefix.slice(0, -1), id);
    }
    for (const key of ["docs", "fileRefs", "folders"]) {
      for (const raw of items(folder[key])) {
        if (entities.length + folders.length >= MAX_ZIP_ENTRIES) {
          throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Too many remote project entries.");
        }
        const member = record(raw);
        const { name } = member;
        if (typeof name !== "string" || /[\\/]/.test(name)) invalid();
        // The wire tree stores each parent once. Charge each flattened path
        // before constructing it, including its repeated prefix and the ZIP name limit.
        const size = Buffer.byteLength(prefix) + Buffer.byteLength(name);
        if (size > 0xffff || size > remaining) {
          throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Remote project paths exceed the byte limit.");
        }
        remaining -= size;
        const path = validateProjectRelativePath(prefix + name);
        if (key === "folders") {
          folders.push(path);
          queue.push({ prefix: path + "/", folder: member });
          continue;
        }
        const id = identifier(member._id ?? member.id);
        if (ids.has(id)) invalid();
        ids.add(id);
        entities.push(key === "docs" ? { path, kind: "doc", docId: id } : { path, kind: "file", fileId: id });
      }
    }
  }
  assertNoCaseCollisions([...folders, ...entities.map(e => e.path)]);
  const rootId = project.rootDoc_id ?? project.rootDocId;
  return {
    rootDoc_id: rootId == null ? undefined : identifier(rootId),
    root: entities.find(e => e.kind === "doc" && e.docId === rootId)?.path,
    compiler: project.compiler == null ? undefined : identifier(project.compiler),
    entities, folders, folderIds,
  };
}

function decodeDoc(docId: string, [lines, version, , ranges, type]: unknown[]): JoinedDoc {
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) invalid();
  // Keep read-only support for older line arrays, including unrecognized tags.
  if (type != null && type !== "history-ot" && type !== "sharejs-text-ot" &&
      (!Array.isArray(lines) || typeof type !== "string" || !/^[\w-]{1,128}$/.test(type))) {
    throw new OverleafMcpError("UNSUPPORTED_OT_FORMAT", "Unsupported document OT format.");
  }
  let text: string;
  if (type === "history-ot") {
    // In History OT the first argument is StringFileRawData, including anchors.
    const data = record(lines);
    if (typeof data.content !== "string") invalid();
    text = data.content;
    ranges = { comments: data.comments ?? [], changes: data.trackedChanges ?? [] };
  } else {
    // ShareJS sends UTF-8 bytes as Latin-1 characters. Leave comment ranges
    // unencoded by omitting encodeRanges from the joinDoc request.
    if (!Array.isArray(lines) || !lines.every(line => typeof line === "string")) invalid();
    text = lines.join("\n");
    if (/[^\u0000-\u00ff]/.test(text)) invalid();
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(text, "latin1"));
    } catch {
      invalid();
    }
  }
  if (Buffer.byteLength(text) > MAX_OT_DOC_BYTES) {
    throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Joined document exceeded the byte limit.");
  }
  return { docId, text, version, ranges, otType: type == null ? undefined : identifier(type) };
}

function rejected(error: unknown) {
  const reason = typeof error === "object" && error && "message" in error ? error.message : error;
  if (reason === "invalid session") return new OverleafMcpError("AUTH_EXPIRED", "Overleaf session expired.");
  return new OverleafMcpError("ACCESS_DENIED", "Overleaf rejected the realtime request.");
}

/** Only an explicit negative response establishes failure after transmit. */
export class UpdateRejected extends OverleafMcpError {}

interface Pending {
  id: number;
  event: "joinProject" | "joinDoc" | "applyOtUpdate";
  update?: { doc: string; v: number; ack?: boolean; applied?: number };
  resolve: (args: unknown[]) => void;
  reject: (error: OverleafMcpError) => void;
}

/** One outstanding request per connection. Never retries after a socket failure. */
export class RealtimeConnection {
  private lastId = 0;
  private welcome?: unknown[];
  private pending?: Pending;
  private readonly failure = new AbortController();

  get failureSignal() {
    return this.failure.signal;
  }

  private constructor(
    private readonly socket: WebSocket,
    private readonly framing: Framing,
    private readonly projectId: string,
    private readonly signal: AbortSignal,
  ) {
    const disconnect = () => this.fail(new OverleafMcpError("NETWORK_ERROR", "Realtime connection closed."));
    socket.on("error", disconnect);
    socket.once("close", disconnect);
    socket.on("message", raw => {
      try {
        this.receive(decodePacket(raw.toString()));
      } catch (error) {
        this.fail(error instanceof OverleafMcpError ? error : new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Invalid socket message."));
      }
    });
    signal.addEventListener("abort", this.cancel, { once: true });
  }

  static async connect(
    transport: WebTransport,
    credential: StoredCredential,
    projectId: string,
    signal: AbortSignal,
  ) {
    if (!transport.connect) throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "WebSocket support is required.");
    const { origin } = canonicalIdentity({ origin: credential.origin, projectId });
    const headers = sessionHeaders(credential);
    const query = new URLSearchParams({ projectId, t: String(Date.now()) });
    const response = await transport.request({ origin, path: "/socket.io/1/?" + query, headers, signal, maxBytes: 8192 });
    let path: string;
    let framing: Framing;
    if ([400, 404, 405].includes(response.status)) {
      // Standard Engine.IO can perform its handshake directly over WebSocket.
      framing = "standard";
      path = "/socket.io/?EIO=4&transport=websocket&" + query;
    } else {
      const match = /^([\w-]+):\d*:\d*:([\w,-]+)$/.exec(response.body.toString().trim());
      if (response.status !== 200 || !match || !match[2].split(",").includes("websocket")) invalid();
      framing = "legacy";
      path = `/socket.io/1/websocket/${match[1]}?${query}`;
    }
    const socket = transport.connect({ origin, path, headers, signal });
    return new RealtimeConnection(socket, framing, projectId, signal);
  }

  private cancel = () => this.fail(new OverleafMcpError("CANCELLED", "Realtime request cancelled."));

  private fail(error: OverleafMcpError) {
    this.failure.abort(this.signal.aborted ? new OverleafMcpError("CANCELLED", "Realtime request cancelled.") : error);
    this.pending?.reject(this.failureSignal.reason);
  }

  private send(packet: Packet) {
    try {
      this.socket.send(encodePacket(packet, this.framing));
    } catch {
      this.fail(new OverleafMcpError("NETWORK_ERROR", "Unable to send realtime request."));
    }
  }

  private receive(packet: Packet) {
    if (packet.type === "ping") return this.send({ type: "pong", data: packet.data });
    if (packet.type === "open") return this.send({ type: "connect" });
    if (packet.type === "disconnect") return this.fail(new OverleafMcpError("NETWORK_ERROR", "Realtime session ended."));
    if (packet.type === "error") return this.fail(rejected(packet.data));
    const pending = this.pending;
    if (packet.type === "event") {
      if (packet.name === "connectionRejected") return this.fail(rejected(packet.args[0]));
      if (packet.name === "otUpdateError") {
        return this.fail(packet.args[0] === "update is too large"
          ? new UpdateRejected("OUTPUT_LIMIT_EXCEEDED", "Overleaf rejected an oversized edit.")
          : new UpdateRejected("SYNC_CONFLICT", "Overleaf rejected the document update."));
      }
      if (packet.name === "otUpdateApplied" && pending?.update && packet.args.length === 1) {
        // Overleaf's DocumentUpdaterController emits only {doc, v} to the
        // sender. A broadcast with an op (even identical text) is someone else's.
        const message = record(packet.args[0]);
        const { doc, v } = message;
        const update = pending.update;
        if (Object.keys(message).length === 2 && doc === update.doc &&
            typeof v === "number" && Number.isSafeInteger(v) && v >= update.v) {
          update.applied = v;
          if (update.ack) pending.resolve([v]);
        }
      }
      if (packet.name === "joinProjectResponse") {
        // The welcome event can arrive before connect() returns to its caller.
        if (!this.lastId) this.welcome = packet.args;
        else if (pending?.event === "joinProject") pending.resolve(packet.args);
      }
    } else if (packet.type === "ack" && pending?.id === packet.id) {
      const [error, ...args] = packet.args;
      if (error) {
        const reason = rejected(error);
        return this.fail(pending.update ? new UpdateRejected(reason.code, reason.message) : reason);
      }
      if (!pending.update) return pending.resolve(args);
      pending.update.ack = true;
      if (pending.update.applied !== undefined) pending.resolve([pending.update.applied]);
    }
  }

  assertHealthy() {
    if (this.signal.aborted) this.cancel();
    this.failureSignal.throwIfAborted();
  }

  private async request(event: Pending["event"], args: unknown[], update?: Pending["update"]) {
    this.assertHealthy();
    if (this.pending) throw new OverleafMcpError("PROJECT_BUSY", "A realtime request is already pending.");
    const id = ++this.lastId;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<unknown[]>((resolve, reject) => {
        this.pending = { id, event, resolve, reject, update };
        const emit = () => this.send({ type: "event", name: event, args, id });
        // Modern Overleaf auto-joins from the handshake query. Older forks
        // require an explicit joinProject event after the connection opens.
        if (event === "joinProject") {
          const schedule = () => { timer = setTimeout(emit, 250); };
          if (this.socket.readyState === 1) schedule();
          else this.socket.once("open", schedule);
        } else emit();
      });
    } finally {
      clearTimeout(timer);
      this.pending = undefined;
    }
  }

  async joinProject(): Promise<ProjectTree> {
    this.assertHealthy();
    const [project] = this.welcome ?? await this.request("joinProject", [{ project_id: this.projectId }]);
    return projectTree(this.projectId, project);
  }

  async joinDoc(docId: string): Promise<JoinedDoc> {
    return decodeDoc(docId, await this.request("joinDoc", [identifier(docId), { supportsHistoryOT: true }]));
  }

  async applyOtUpdate(doc: JoinedDoc, op: OtOperation, after: string): Promise<number> {
    const { docId, version } = doc;
    const update = { doc: docId, v: version };
    // ShareJsUpdateManager checks the resulting snapshot before persisting
    // untransformed edits. The length in this protocol counts UTF-16 units.
    const hash = doc.otType === "sharejs-text-ot"
      ? createHash("sha1").update("blob " + after.length + "\0").update(after).digest("hex")
      : undefined;
    const [applied] = await this.request("applyOtUpdate", [docId, { ...update, op, hash }], update);
    this.assertHealthy();
    return applied as number;
  }

  close() {
    this.signal.removeEventListener("abort", this.cancel);
    this.socket.close();
  }
}
