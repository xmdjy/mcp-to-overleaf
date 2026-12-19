import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import type { WebRequest, WebResponse, WebTransport } from "../../src/backends/web/transport.js";
import { zip } from "./zip.mjs";

type Node = { name: string; _id: string };
type Folder = Node & { folders: Folder[]; docs: Node[]; fileRefs: Node[] };

// UpdateManager._sanitizeUpdate operates on the individual UTF-16 units
// of inserted text. ShareJsUpdateManager splits the resulting line endings.
export function shareJsSnapshot(before: string, edits: { p: number; d?: string; i?: string }[]) {
  let text = before;
  for (const { p, d = "", i = "" } of edits) {
    if (!text.startsWith(d, p)) throw new Error("Delete mismatch");
    const inserted = i.replace(/[\ud800-\udfff]/g, "\uFFFD");
    text = text.slice(0, p) + inserted + text.slice(p + d.length);
  }
  return text.split(/\r\n?|\n/).join("\n");
}

export class MockWebTransport implements WebTransport {
  constructor(readonly projectId = "a".repeat(24)) {}

  main = "hello";
  second = "world";
  liveMain?: string;
  modern = false;
  historyOt = false;
  otType = "sharejs-text-ot";
  otRequests: string[] = [];
  otFailure?: "error" | "disconnect" | "ackError";
  omitOtType = false;
  review?: { comments: unknown[]; changes: unknown[] | null };
  private notifications = new Set<(event: string, ...args: unknown[]) => void>();
  broadcast = (event: string, ...args: unknown[]) => {
    for (const emit of this.notifications) emit(event, ...args);
  };
  failDoc?: string;
  concurrentPrefix = "";
  onWrite?: () => void;
  versions = new Map<string, number>();
  assets = new Map([["figures/image.pdf", Buffer.from("%PDF-image")]]);
  private created = new Map<string, { path: string; text: string }>();
  private nextId = 2;
  omitDocAck = false;
  staleAnchor = false;
  autoJoin = true;
  requests: WebRequest[] = [];
  sockets: WebRequest[] = [];
  sent: string[] = [];
  joins: string[] = [];
  docSockets = new Map<string, WebRequest[]>();
  closed = 0;
  commentsStatus = 200;
  threads: unknown = {
    first: { messages: [{ content: "check introduction", user: { first_name: "Alice", email: "sensitive" } }] },
    last: { messages: [{ content: "done" }], resolved: true },
  };
  outputs = ["figure.pdf", "output.pdf", "output.log", "output.blg"];
  compileStatus = "success";
  compileHttpStatus = 200;
  build = "abc-123";
  outputUrl = (path: string) => `/project/${this.projectId}/user/123/build/${this.build}/output/${path}`;
  pdf = "%PDF-1.4\n";
  log = "Output written on output.pdf (3 pages, 5543 bytes).";
  project = {
    rootDoc_id: "d1",
    compiler: "pdflatex",
    rootFolder: [{
      _id: "root", name: "", fileRefs: [],
      docs: [{ _id: "d1", name: "main.tex" }, { _id: "d2", name: "second.tex" }],
      folders: [{ _id: "fig", name: "figures", docs: [], folders: [], fileRefs: [{ _id: "f1", name: "image.pdf" }] }],
    } as Folder],
  };

  private folders(): Map<string, { prefix: string; folder: Folder }> {
    const result = new Map([["root", { prefix: "", folder: this.project.rootFolder[0] }]]);
    for (const { prefix, folder } of result.values()) {
      for (const sub of folder.folders) result.set(sub._id, { prefix: prefix + sub.name + "/", folder: sub });
    }
    return result;
  }

  private docText(docId: string) {
    if (docId === this.project.rootDoc_id) return this.liveMain ?? this.main;
    return this.created.get(docId)?.text ?? this.second;
  }

  async request(request: WebRequest): Promise<WebResponse> {
    this.requests.push(request);
    const path = request.path.split("?")[0];
    const reply = (body: unknown, status = 200, headers?: Record<string, string>) => ({
      status, body: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
      headers: new Headers(headers),
    });
    if (path === "/project") return reply('<meta name="ol-csrfToken" content="proof">');
    if (path === "/api/project") return reply({ projects: [{ projectId: this.projectId, name: "Paper" }] });
    if (path === "/socket.io/1/") return this.modern ? reply("", 404) : reply("testsid:60:60:websocket,xhr-polling");
    if (path.endsWith("/download/zip")) {
      return reply(zip({
        [this.project.rootFolder[0].docs[0].name]: this.main, "second.tex": this.second, ...Object.fromEntries(this.assets),
        ...Object.fromEntries([...this.created.values()].map(doc => [doc.path, doc.text])),
        "main.pdf": "generated", "main.log": "generated",
      }), 200, { "X-History-Version": "178" });
    }
    if (path.includes("/file/")) {
      const id = path.split("/").at(-1);
      for (const { folder, prefix } of this.folders().values()) {
        const file = folder.fileRefs.find(e => e._id === id);
        if (file) return reply(this.assets.get(prefix + file.name));
      }
      return reply("", 404);
    }
    if (request.method === "POST" && /\/(upload|folder|doc)$/.test(path)) {
      this.onWrite?.();
      if (request.headers?.["X-CSRF-Token"] !== "proof") return reply("", 403);
      if (path.endsWith("/upload")) {
        const id = new URL(request.path, request.origin).searchParams.get("folder_id") ?? "root";
        const parent = this.folders().get(id);
        const form = request.body as FormData;
        const name = form.get("name"), file = form.get("qqfile");
        if (!parent || typeof name !== "string" || !(file instanceof Blob)) return reply("", 400);
        const _id = "f" + this.nextId++;
        const old = parent.folder.fileRefs.find(e => e.name === name);
        if (old) old._id = _id;
        else parent.folder.fileRefs.push({ name, _id });
        this.assets.set(parent.prefix + name, Buffer.from(await file.arrayBuffer()));
        this.broadcast("reciveNewFile", id, { _id, name }, "editor", null, "user");
        return reply({ success: true, entity_type: "file", entity_id: _id });
      }
      const { name, parent_folder_id } = JSON.parse(String(request.body));
      const parent = this.folders().get(parent_folder_id ?? "root");
      if (!parent) return reply("", 400);
      const entity = { name, _id: "new" + this.nextId++ };
      if (path.endsWith("/doc")) {
        parent.folder.docs.push(entity);
        this.created.set(entity._id, { path: parent.prefix + name, text: "" });
      } else parent.folder.folders.push({ ...entity, folders: [], fileRefs: [], docs: [] });
      this.broadcast(path.endsWith("/doc") ? "reciveNewDoc" : "reciveNewFolder", parent.folder._id, entity, "user");
      return reply(entity);
    }
    if (path.endsWith("/threads")) return reply(this.threads, this.commentsStatus);
    if (path.endsWith("/compile")) {
      return reply({
        status: this.compileStatus, clsiServerId: "clsi-1",
        outputFiles: this.outputs.map(name => ({ path: name, build: this.build, url: this.outputUrl(name) })),
      }, this.compileHttpStatus);
    }
    if (path.endsWith("/sync/code")) return reply({ pdf: [{ page: 2 }, { page: 2 }] });
    if (path.endsWith("/output.pdf")) return reply(this.pdf);
    if (path.endsWith("/output.log")) return reply(this.log);
    if (path.endsWith(".blg")) return reply("This is BibTeX");
    return reply("", 404);
  }

  connect(request: WebRequest): WebSocket {
    this.sockets.push(request);
    const events = new EventEmitter();
    const frame = (s: string) => events.emit("message", Buffer.from(s));
    const emit = (name: string, ...args: unknown[]) => queueMicrotask(() => frame(this.modern
      ? "42" + JSON.stringify([name, ...args])
      : "5:::" + JSON.stringify({ name, args })));
    this.notifications.add(emit);
    const socket = Object.assign(events, {
      readyState: 1,
      close: () => { this.notifications.delete(emit); this.closed++; events.emit("close"); },
      send: (s: string) => {
        this.sent.push(s);
        if (s === "40") return queueMicrotask(() => frame("40"));
        if (s === "2::" || s === "3probe") return;
        const [, id, body] = /^(?:5:|42)(\d+)(?:\+::)?(.+)$/.exec(s)!;
        const data = JSON.parse(body);
        const [event, docId, update] = this.modern ? data : [data.name, ...data.args];
        const version = this.versions.get(docId) ?? (this.historyOt ? 18 : 12);
        const ack = (...args: unknown[]) => queueMicrotask(() =>
          frame((this.modern ? "43" + id : "6:::" + id + "+") + JSON.stringify([null, ...args])));
        if (event === "joinProject") {
          if (!this.autoJoin) ack(this.project);
        } else if (event === "joinDoc") {
          this.joins.push(docId);
          this.docSockets.set(docId, [...(this.docSockets.get(docId) ?? []), request]);
          const text = this.docText(docId);
          if (this.omitDocAck) return;
          if (this.historyOt) {
            const pos = text.lastIndexOf("\n") + 1;
            const ranges = [{ pos, length: text.length - pos }];
            const content = { content: text, trackedChanges: this.review?.changes,
              comments: this.review?.comments ?? [{ id: docId === "d1" ? "first" : "last", ranges }] };
            ack(content, version, [], null, "history-ot");
            return;
          }
          const lines = Buffer.from(text).toString("latin1").split("\n");
          const op = { t: docId === "d1" ? "first" : "last", p: 0, c: this.staleAnchor ? "not present" : text.slice(0, 5) };
          ack(lines, version, [], this.review ?? { comments: [{ op }], changes: [] }, ...(this.omitOtType ? [] : [this.otType]));
        } else if (event === "applyOtUpdate") {
          this.onWrite?.();
          this.otRequests.push(docId);
          const failure = (!this.failDoc || this.failDoc === docId) && this.otFailure;
          if (failure === "ackError") {
            return queueMicrotask(() => frame((this.modern ? "43" + id : "6:::" + id + "+") + '["rejected"]'));
          }
          ack();
          if (failure === "disconnect") return queueMicrotask(() => events.emit("close"));
          const reject = () => emit("otUpdateError", "rejected", { doc_id: docId });
          if (failure || update.v !== version || update.doc !== docId) return reject();
          let text = this.docText(docId).replace(/\r\n?/g, "\n");
          if (this.historyOt) {
            let cursor = 0, output = "";
            for (const part of update.op[0].textOperation) {
              if (typeof part === "string") output += part;
              else {
                if (part > 0) output += text.slice(cursor, cursor + part);
                cursor += Math.abs(part);
              }
            }
            if (cursor !== text.length) return reject();
            text = output;
          } else {
            try {
              text = shareJsSnapshot(text, update.op);
            } catch {
              return reject();
            }
          }
          text = this.concurrentPrefix + text;
          if (docId === this.project.rootDoc_id) this.main = text;
          else if (docId === "d2") this.second = text;
          else this.created.get(docId)!.text = text;
          this.versions.set(docId, version + (this.concurrentPrefix ? 2 : 1));
          emit("otUpdateApplied", { doc: docId, v: version });
        }
      },
    });
    queueMicrotask(() => {
      events.emit("open");
      if (this.modern) {
        frame('0{"sid":"modern"}');
        frame("2probe");
      } else {
        frame("1::");
        frame("2::");
        if (this.autoJoin) frame("5:::" + JSON.stringify({ name: "joinProjectResponse", args: [{ project: this.project }] }));
      }
    });
    return socket as unknown as WebSocket;
  }
}
