import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { NativeWebTransport } from "../src/backends/web/transport.js";
import { WebBackend } from "../src/backends/web/client.js";
import { decodePacket, encodePacket } from "../src/backends/web/realtime/packets.js";
import { CompileRunner } from "../src/latex/compiler.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { loadConfig, MAX_ZIP_BYTES } from "../src/config.js";
import { MockWebTransport } from "./fixtures/web.js";

const credential = { origin: "https://test.example", profile: "default", mode: "web" as const, cookie: "overleaf.sid=test" };
const id = "a".repeat(24);
let homeDir: string, transport: MockWebTransport, client: WebBackend;
beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "web-test-"));
  transport = new MockWebTransport(id);
  client = new WebBackend(transport, credential, { homeDir, timeoutSec: 1 });
});
afterEach(() => rmSync(homeDir, { recursive: true }));

describe("read-only realtime", () => {
  it.each([
    ['5:7+::{"name":"joinDoc","args":["d"]}', "legacy", "event"],
    ['427["joinDoc","d"]', "standard", "event"],
    ['6:::7+[null,["text"],1]', "legacy", "ack"],
    ['437[null,["text"],1]', "standard", "ack"],
    ["2::", "legacy", "ping"],
    ["2probe", "standard", "ping"],
    ["3probe", "standard", "pong"],
    ['44{"message":"denied"}', "standard", "error"],
    ["7:::denied", "legacy", "error"],
  ] as const)("round-trips %s", (frame, mode, kind) => {
    const packet = decodePacket(frame);
    expect(packet.type).toBe(kind);
    expect(encodePacket(packet, mode)).toBe(frame);
  });

  it.each(["42bad", "6:::1+{}", '5:::{"name":7}', "invalid"])("rejects malformed packet %s", frame => {
    expect(() => decodePacket(frame)).toThrow(expect.objectContaining({ code: "PROTOCOL_UNSUPPORTED" }));
  });

  it.each(["legacy", "ack", "standard"])("joins the %s project and verifies just one UTF-8 document", async mode => {
    transport.modern = mode === "standard";
    transport.autoJoin = mode === "legacy";
    transport.main = "é\n文章";
    const snapshot = await client.snapshot(id, { verifyPaths: ["main.tex"] });
    expect(snapshot).toMatchObject({ backend: "web", compiler: "pdflatex", root: "main.tex", historyVersion: "178" });
    expect(snapshot.entries).toMatchObject([
      { path: "figures/image.pdf", kind: "file", fileId: "f1" },
      { path: "main.tex", kind: "doc", docId: "d1", docVersion: 12, otType: "sharejs-text-ot" },
      { path: "second.tex", kind: "doc", docId: "d2" },
    ]);
    expect(readFileSync(join(homeDir, "blobs", snapshot.entries[1].sha256), "utf8")).toBe(transport.main);
    expect(transport.requests.find(r => r.path.endsWith("/download/zip"))?.maxBytes).toBe(MAX_ZIP_BYTES);
    expect(transport.sockets[0].headers?.Cookie).toBe(credential.cookie);
    expect(transport.sockets[0].path).toContain("projectId=" + id);
    expect(transport.sent).toContain(mode === "standard" ? "3probe" : "2::");
    expect(transport.joins).toEqual(["d1"]);
    expect(transport.closed).toBe(1);
  });

  it("verifies the default root in a history-ot project without joining unrelated documents", async () => {
    transport.main = "Résumé\n正文";
    transport.historyOt = true;
    const snapshot = await client.snapshot(id, { verifyRoot: true });
    expect(snapshot.entries[1]).toMatchObject({ docVersion: 18, otType: "history-ot" });
    expect(transport.joins).toEqual(["d1"]);
  });

  it("closes the socket and distinguishes cancellation from a missing ACK", async () => {
    transport.omitDocAck = true;
    const controller = new AbortController();
    const pending = client.snapshot(id, { verifyRoot: true, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    const short = new WebBackend(transport, credential, { homeDir, timeoutSec: 0.1 });
    await expect(short.snapshot(id, { verifyRoot: true })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(transport.closed).toBe(2);
  });

  it("rejects oversize entity paths before expanding the project tree or downloading the archive", async () => {
    transport.project.rootFolder[0].folders[0].name = "a".repeat(65536);
    await expect(client.snapshot(id)).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
    expect(transport.requests.some(r => r.path.endsWith("/download/zip"))).toBe(false);
  });

  it("rejects a ZIP/live edit race", async () => {
    transport.liveMain = "collaborator changed this";
    await expect(client.snapshot(id, { verifyPaths: ["main.tex"] })).rejects.toMatchObject({ code: "STALE_BASE" });
    expect(transport.closed).toBe(1);
  });

  it("does not treat an incomplete ZIP or inconsistent entity list as a deletion", async () => {
    transport.project.rootFolder[0].docs.push({ _id: "d3", name: "missing.tex" });
    await expect(client.snapshot(id)).rejects.toMatchObject({ code: "STALE_BASE" });
  });
});

describe("remote compile provenance", () => {
  const compile = () => client.compile(id, { buildDir: homeDir, root: "main.tex", rootDocId: "d1", engine: "pdflatex" });

  it("refuses an explicit override before POST when the joined project uses another compiler", async () => {
    transport.project.compiler = "xelatex";
    await expect(compile()).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE", details: { requestedEngine: "pdflatex", configuredEngine: "xelatex" },
      message: expect.stringMatching(/project.*compiler/i),
    });
    expect(transport.requests.some(request => request.method === "POST")).toBe(false);
    expect(transport.closed).toBe(1);
  });

  it.each([
    ["timedout", "COMPILE_TIMEOUT"],
    ["timeout", "COMPILE_TIMEOUT"],
    ["timed-out", "COMPILE_TIMEOUT"],
    ["compile-in-progress", "PROJECT_BUSY"],
    ["project-too-large", "OUTPUT_LIMIT_EXCEEDED"],
    ["unavailable", "NETWORK_ERROR"],
    ["terminated", "NETWORK_ERROR"],
  ])("classifies CLSI %s and keeps the returned build's diagnostics", async (status, code) => {
    transport.compileStatus = status;
    await expect(compile()).rejects.toMatchObject({
      code, details: { status }, ...(code === "PROJECT_BUSY" && { retryable: true }),
    });
    expect(readFileSync(join(homeDir, "output.log"), "utf8")).toBe(transport.log);
    expect(readFileSync(join(homeDir, "output.blg"), "utf8")).toBe("This is BibTeX");
    expect(transport.requests.filter(request => request.method === "POST")).toHaveLength(1);
  });

  it("reports project contention without requiring any build identifiers or outputs", async () => {
    transport.compileStatus = "compile-in-progress";
    transport.outputs = [];
    await expect(compile()).rejects.toMatchObject({ code: "PROJECT_BUSY", retryable: true });
    expect(readdirSync(homeDir)).toEqual([]);
  });

  it("retains inline diagnostics when the service terminated before producing a manifest", async () => {
    const request = transport.request.bind(transport);
    transport.request = async options => {
      const response = await request(options);
      if (options.path.endsWith("/compile")) {
        response.body = Buffer.from(JSON.stringify({ status: "terminated", compilerOutput: "! Timed out." }));
      }
      return response;
    };
    await expect(compile()).rejects.toMatchObject({ code: "NETWORK_ERROR", details: { status: "terminated" } });
    expect(readFileSync(join(homeDir, "output.log"), "utf8")).toBe("! Timed out.");
  });

  it("preserves the diagnostics and classification when a terminated build leaves a truncated PDF", async () => {
    transport.compileStatus = "terminated";
    transport.pdf = "";
    await expect(compile()).rejects.toMatchObject({ code: "NETWORK_ERROR", details: { status: "terminated" } });
    expect(readFileSync(join(homeDir, "output.log"), "utf8")).toBe(transport.log);
    expect(readdirSync(homeDir)).not.toContain("output.pdf");
  });

  it("keeps available logs and the CLSI status when a partial build lost its PDF", async () => {
    transport.compileStatus = "timedout";
    const request = transport.request.bind(transport);
    transport.request = async options => {
      const response = await request(options);
      return options.path.includes("/output.pdf") ? { ...response, status: 404 } : response;
    };
    await expect(compile()).rejects.toMatchObject({ code: "COMPILE_TIMEOUT" });
    expect(readdirSync(homeDir).sort()).toEqual(["output.blg", "output.log"]);
  });

  it("blocks the remote POST for unpublished edits unless the divergence is explicitly accepted", async () => {
    const config = loadConfig({ OVERLEAF_MCP_HOME: homeDir });
    const state = new StateStore(config);
    try {
      const runner = new CompileRunner(config, state);
      const request = {
        root: "main.tex", engine: "pdflatex", snapshot: await client.snapshot(id), localDiverged: true,
        remote: (options: Parameters<WebBackend["compile"]>[1]) => client.compile(id, options),
      };
      await expect(runner.run(request)).rejects.toMatchObject({ code: "LOCAL_DIVERGED" });
      expect(transport.requests.some(r => r.method === "POST")).toBe(false);
      const result = await runner.run({ ...request, allowDivergedRemote: true });
      expect(result).toMatchObject({ localDiverged: true, status: "success", pageCount: 3 });
      expect(transport.requests.filter(r => r.path.endsWith("/compile"))).toHaveLength(1);
      expect(JSON.parse(state.getBuild(result.buildId)!.remoteContextJson!)).toMatchObject({ remoteBuildId: "abc-123" });
    } finally {
      state.close();
    }
  });

  it.each(["success", "error"])("downloads this build's PDF, log and bibliography log on %s", async status => {
    transport.compileStatus = status;
    const build = await compile();
    expect(build.status).toBe(status);
    expect(readdirSync(homeDir).sort()).toEqual(["output.blg", "output.log", "output.pdf"]);
    expect(readFileSync(join(homeDir, "output.pdf"), "utf8")).toBe(transport.pdf);
    const request = transport.requests.find(r => r.path.endsWith("/compile"))!;
    expect(request.method).toBe("POST");
    expect(request.headers?.["X-CSRF-Token"]).toBe("proof");
    const body = JSON.parse(String(request.body));
    expect(body).toMatchObject({ rootDoc_id: "d1", compiler: "pdflatex", rootResourcePath: "main.tex" });
    expect(body.editorId).toMatch(/^[a-f0-9-]+$/);
    expect(build.remoteContext).toMatchObject({
      projectId: id, editorId: body.editorId, remoteBuildId: "abc-123", clsiServerId: "clsi-1",
      outputManifest: transport.outputs.map(path => ({ path })),
    });
    expect(JSON.stringify(build.remoteContext)).not.toContain("/build/");
    expect(await client.syncCode(build.remoteContext!, { file: "a b.tex", line: 12, column: 9 })).toEqual([2]);
    const url = new URL(transport.requests.at(-1)!.path, credential.origin);
    expect(url.pathname).toBe("/project/" + id + "/sync/code");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      file: "a b.tex", line: "12", column: "9", editorId: body.editorId, buildId: "abc-123", clsiserverid: "clsi-1",
    });
  });

  it("never follows an artifact redirect to a previous build on the same origin", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('<meta name="ol-csrfToken" content="proof">'))
      .mockResolvedValueOnce(Response.json({
        status: "success", buildId: "new", outputFiles: [{ path: "output.pdf", build: "new" }],
      }))
      .mockResolvedValueOnce(Response.redirect(credential.origin + "/project/" + id + "/build/old/output/output.pdf"))
      .mockResolvedValueOnce(new Response("%PDF-1.4 old"));
    vi.stubGlobal("fetch", fetch);
    try {
      const web = new WebBackend(new NativeWebTransport(), credential, { homeDir, timeoutSec: 1 });
      await expect(web.compile(id, {
        buildDir: homeDir, root: "main.tex", engine: "pdflatex",
        verifiedProject: { projectKey: credential.origin + "/project/" + id, compiler: "pdflatex" },
      }))
        .rejects.toMatchObject({ code: "PROTOCOL_UNSUPPORTED" });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(readdirSync(homeDir)).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves a failed build without a PDF when only figure.pdf is listed", async () => {
    transport.outputs = ["figure.pdf", "output.log"];
    transport.compileStatus = "error";
    await expect(compile()).resolves.toMatchObject({ status: "error" });
    expect(readdirSync(homeDir)).toEqual(["output.log"]);
  });

  it.each([
    ["timeout", 200, "COMPILE_TIMEOUT"],
    ["validation-problems", 200, "INVALID_ARGS"],
    ["error", 429, "RATE_LIMITED"],
    ["error", 400, "INVALID_ARGS"],
  ] as const)("classifies %s / HTTP %i without reposting", async (status, http, code) => {
    transport.compileStatus = status;
    transport.compileHttpStatus = http;
    await expect(compile()).rejects.toMatchObject({ code });
    expect(transport.requests.filter(r => r.path.endsWith("/compile"))).toHaveLength(1);
  });

  it.each(["https://foreign.example/file", "/project/" + id + "/build/old/output/output.pdf"])(
    "does not fetch untrusted or stale output URLs %s", async url => {
      transport.outputUrl = () => url;
      await expect(compile()).rejects.toMatchObject({ code: expect.stringMatching(/POLICY_DENIED|PROTOCOL_UNSUPPORTED/) });
      expect(transport.requests.some(r => r.path === url)).toBe(false);
    });
});

describe("review threads", () => {
  it("matches a thread with its source position and strips unneeded fields", async () => {
    const result = await client.comments(id, { status: "open", includeContext: true });
    expect(result).toMatchObject({
      coverage: "complete", untrusted: true,
      threads: [{ threadId: "first", path: "main.tex", line: 1, messages: [{ content: "check introduction" }] }],
    });
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(transport.joins).toEqual(["d1"]);
    expect(transport.requests.every(r => !r.method || r.method === "GET")).toBe(true);
  });

  it("bounds the set of joined docs to the requested path and resolved status", async () => {
    const result = await client.comments(id, { path: "second.tex", status: "resolved" });
    expect(result).toMatchObject({ coverage: "complete", threads: [{ threadId: "last", path: "second.tex" }] });
    expect(transport.joins).toEqual(["d2"]);
  });

  it("discloses an incomplete anchor search", async () => {
    transport.threads = { missing: { messages: [] } };
    for (let i = 0; i < 30; i++) transport.project.rootFolder[0].docs.push({ _id: "extra" + i, name: i + ".tex" });
    expect(await client.comments(id, { status: "all" })).toMatchObject({ coverage: "partial", threads: [{ threadId: "missing" }] });
    expect(transport.joins.length).toBeLessThan(30);
  });

  it("uses history-ot ranges for a UTF-8 source anchor", async () => {
    transport.main = "first line\n日本語";
    transport.historyOt = true;
    expect(await client.comments(id, { includeContext: true })).toMatchObject({
      coverage: "complete",
      threads: [{ threadId: "first", path: "main.tex", line: 2, context: "日本語" }],
    });
  });

  it("reports partial coverage instead of trusting stale anchor text in the requested document", async () => {
    transport.staleAnchor = true;
    expect(await client.comments(id, { path: "main.tex" })).toMatchObject({ coverage: "partial", threads: [] });
  });

  it("reports forbidden coverage without attempting document joins", async () => {
    transport.commentsStatus = 403;
    expect(await client.comments(id)).toMatchObject({ coverage: "forbidden", threads: [] });
    expect(transport.sockets).toHaveLength(0);
  });

  it("reports unsupported coverage on stock CE", async () => {
    transport.commentsStatus = 404;
    await expect(client.comments(id)).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE", details: { coverage: "unsupported" },
    });
  });
});
