import { EventEmitter } from "node:events";
import { crc32 } from "node:zlib";
import type WebSocket from "ws";
import type { WebRequest, WebResponse, WebTransport } from "../../src/backends/web/transport.js";

// Small stored ZIP with real file headers, central directory and CRCs.
function zip(files: Record<string, string>) {
  const data: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path), bytes = Buffer.from(content);
    const header = Buffer.alloc(30), record = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    data.push(header, name, bytes);
    directory.push(record, name);
    offset += header.length + name.length + bytes.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, central, end]);
}

export class MockWebTransport implements WebTransport {
  constructor(readonly projectId = "a".repeat(24)) {}

  main = "hello";
  second = "world";
  liveMain?: string;
  modern = false;
  historyOt = false;
  omitDocAck = false;
  staleAnchor = false;
  autoJoin = true;
  requests: WebRequest[] = [];
  sockets: WebRequest[] = [];
  sent: string[] = [];
  joins: string[] = [];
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
      docs: [{ _id: "d1", name: "main.tex" }, { _id: "d2", name: "second.tex" }],
      folders: [{ name: "figures", fileRefs: [{ _id: "f1", name: "image.pdf" }] }],
    }],
  };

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
        "main.tex": this.main, "second.tex": this.second, "figures/image.pdf": "%PDF-image",
        "main.pdf": "generated", "main.log": "generated",
      }), 200, { "X-History-Version": "178" });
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
    const socket = Object.assign(events, {
      readyState: 1,
      close: () => { this.closed++; events.emit("close"); },
      send: (s: string) => {
        this.sent.push(s);
        if (s === "40") return queueMicrotask(() => frame("40"));
        if (s === "2::" || s === "3probe") return;
        const [, id, body] = /^(?:5:|42)(\d+)(?:\+::)?(.+)$/.exec(s)!;
        const data = JSON.parse(body);
        const [event, docId] = this.modern ? data : [data.name, ...data.args];
        const ack = (...args: unknown[]) => queueMicrotask(() =>
          frame((this.modern ? "43" + id : "6:::" + id + "+") + JSON.stringify([null, ...args])));
        if (event === "joinProject") {
          if (!this.autoJoin) ack(this.project);
        } else if (event === "joinDoc") {
          this.joins.push(docId);
          const text = docId === "d1" ? this.liveMain ?? this.main : this.second;
          if (this.omitDocAck) return;
          if (this.historyOt) {
            const pos = text.lastIndexOf("\n") + 1;
            const ranges = [{ pos, length: text.length - pos }];
            const content = { content: text, comments: [{ id: docId === "d1" ? "first" : "last", ranges }] };
            ack(content, 18, [], null, "history-ot");
            return;
          }
          const lines = Buffer.from(text).toString("latin1").split("\n");
          const op = { t: docId === "d1" ? "first" : "last", p: 0, c: this.staleAnchor ? "not present" : text.slice(0, 5) };
          ack(lines, 12, [], { comments: [{ op }] }, "sharejs-text-ot");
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
