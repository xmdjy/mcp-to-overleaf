import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { buffer, json } from "node:stream/consumers";
import { deserialize, serialize } from "node:v8";
import { WebSocketServer } from "ws";
import { zip } from "./zip.mjs";

const projectId = "abc123abc123abc123abc123";
const prefix = "/project/" + projectId;
const docId = "doc1";
const buildId = "build-42";

function authenticated(req) {
  return req.headers.cookie === "overleaf_session2=private-test-value" && req.headers["user-agent"] === "Fixture Browser/1";
}

// A single writable Web project. ZIP exports, live documents and asset downloads
// all read the same state so the client must actually publish before compiling.
export function attachOverleaf(server, state, save = () => {}) {
  const { files, writes, project } = state;

  async function handle(req, res) {
    state.requests++;
    const origin = new URL("http://" + req.headers.host).origin;
    const { pathname, searchParams } = new URL(req.url, origin);
    const reject = status => res.writeHead(status).end();
    const reply = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (!authenticated(req)) return reject(401);
    if (req.method === "POST") {
      if (req.headers.origin !== origin || req.headers["x-csrf-token"] !== "test-csrf") return reject(403);
      if (pathname === "/api/project") {
        return reply({ projects: [{ id: projectId, name: "Local fixture", accessLevel: "owner" }], totalSize: 1 });
      }
      if (pathname === prefix + "/upload") {
        writes.push("upload");
        const form = await new Response(await buffer(req), { headers: req.headers }).formData();
        const asset = form.get("qqfile");
        if (searchParams.get("folder_id") !== "root" || form.get("name") !== "plot.pdf" || asset.name !== "plot.pdf") {
          return reject(400);
        }
        files["plot.pdf"] = Buffer.from(await asset.arrayBuffer());
        project.rootFolder[0].fileRefs.push({ _id: "file1", name: "plot.pdf" });
        return reply({ success: true, entity_type: "file", entity_id: "file1" });
      }
      if (pathname === prefix + "/compile") {
        const compile = await json(req);
        if (compile.rootResourcePath !== "main.tex" || compile.rootDoc_id !== docId || !compile.editorId ||
            compile.compiler !== "pdflatex" || !files["plot.pdf"] || !files["main.tex"].includes("\\includegraphics{plot.pdf}")) {
          return reject(422);
        }
        state.compile = compile;
        return reply({
          status: "success", buildId, clsiServerId: "clsi-1",
          outputFiles: [{ path: "output.pdf" }, { path: "output.log" }],
        });
      }
      return reject(404);
    }
    if (pathname === "/project") {
      return res.end('<meta name="ol-csrfToken" content="test-csrf"><meta name="ol-user_id" content="42">');
    }
    if (pathname === "/socket.io/1/" && searchParams.get("projectId") === projectId) {
      return res.end("session:60:60:websocket");
    }
    if (pathname === prefix + "/download/zip") {
      res.setHeader("X-History-Version", String(state.version));
      return res.end(zip(files));
    }
    if (pathname === prefix + "/threads") {
      return reply({ review: { messages: [{ content: "Please add the figure." }] } });
    }
    if (pathname === prefix + "/file/file1" && files["plot.pdf"]) return res.end(files["plot.pdf"]);
    const { compile } = state;
    if (!compile || searchParams.get("clsiserverid") !== "clsi-1") return reject(404);
    const output = prefix + "/build/" + buildId + "/output/";
    if (pathname === output + "output.pdf") return res.end("%PDF-1.4\n% compiled manuscript\n%%EOF\n");
    if (pathname === output + "output.log") return res.end("Output written on output.pdf (2 pages, 512 bytes).");
    if (pathname === prefix + "/sync/code" && searchParams.get("buildId") === buildId &&
        searchParams.get("editorId") === compile.editorId && searchParams.get("file") === "main.tex" &&
        searchParams.get("line") === "8") {
      return reply({ pdf: [{ page: 2 }] });
    }
    return reject(404);
  }

  server.on("request", (req, res) => {
    handle(req, res).catch(error => {
      state.errors.push(error);
      res.destroy();
    }).finally(save);
  });
  const sockets = new WebSocketServer({ server, path: "/socket.io/1/websocket/session" });
  sockets.on("error", error => state.errors.push(error));
  sockets.on("connection", (ws, req) => {
    const origin = new URL("http://" + req.headers.host).origin;
    if (!authenticated(req) || req.headers.origin !== origin ||
        new URL(req.url, origin).searchParams.get("projectId") !== projectId) return ws.close();
    state.connections++;
    const emit = (name, data) => ws.send("5:::" + JSON.stringify({ name, args: [data] }));
    ws.send("1::");
    emit("joinProjectResponse", { project });
    ws.on("message", raw => {
      const frame = /^5:(\d+)\+::(.+)$/s.exec(raw.toString());
      if (!frame) return ws.close();
      const { name, args: [id, update] } = JSON.parse(frame[2]);
      const ack = (...args) => ws.send("6:::" + frame[1] + "+" + JSON.stringify([null, ...args]));
      if (name === "joinProject") return ack(project);
      if (id !== docId) return ws.close();
      let text = files["main.tex"];
      if (name === "joinDoc") {
        const op = { t: "review", p: text.indexOf("Figure"), c: "Figure" };
        const lines = Buffer.from(text).toString("latin1").split("\n");
        return ack(lines, state.version, [], { comments: [{ op }] }, "sharejs-text-ot");
      }
      if (name !== "applyOtUpdate") return ws.close();
      writes.push("applyOtUpdate");
      if (update.v !== state.version || update.doc !== docId) return emit("otUpdateError", "stale");
      for (const { p, i = "", d = "" } of update.op) {
        if (!text.startsWith(d, p)) return emit("otUpdateError", "conflict");
        text = text.slice(0, p) + i + text.slice(p + d.length);
      }
      files["main.tex"] = text;
      state.version++;
      save();
      ack();
      emit("otUpdateApplied", { doc: docId, v: update.v });
    });
  });
  return sockets;
}

export async function startOverleaf(t, home, source, figure) {
  const state = {
    files: { "main.tex": source }, writes: [], requests: 0, connections: 0, errors: [], version: 17,
    project: {
      _id: projectId, rootDoc_id: docId, compiler: "pdflatex",
      rootFolder: [{ _id: "root", docs: [{ _id: docId, name: "main.tex" }], folders: [], fileRefs: [] }],
    },
  };
  if (figure) {
    state.files["plot.pdf"] = figure;
    state.project.rootFolder[0].fileRefs.push({ _id: "file1", name: "plot.pdf" });
  }
  const server = createServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
    t.diagnostic("Loopback listen denied (" + error.code + "). Using in-memory HTTP and WebSocket streams.");
    const file = join(home, "mock.bin");
    writeFileSync(file, serialize(state));
    return {
      origin: "http://127.0.0.1",
      env: { MOCK_STATE: file, NODE_OPTIONS: "--import=" + new URL("./stdio-streams.mjs", import.meta.url).href },
      get state() { return deserialize(readFileSync(file)); },
    };
  }
  const sockets = attachOverleaf(server, state);
  t.diagnostic("Using loopback HTTP and WebSocket server.");
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (state.errors.length) throw state.errors[0];
  });
  return { origin: "http://127.0.0.1:" + server.address().port, state };
}
