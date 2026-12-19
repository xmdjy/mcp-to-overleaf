import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebBackend } from "../src/backends/web/client.js";
import { loadConfig, MAX_OT_DOC_BYTES, MAX_ZIP_UNCOMPRESSED_BYTES } from "../src/config.js";
import { MemoryCredentialStore } from "../src/overleaf/credentials.js";
import { projectKey } from "../src/overleaf/project-resolver.js";
import { reconcile } from "../src/overleaf/reconcile.js";
import { scanWorkspace, sha256 } from "../src/overleaf/snapshot.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { createMcpOverleafServer } from "../src/server.js";
import { MockWebTransport, shareJsSnapshot } from "./fixtures/web.js";

describe("text OT", () => {
  it("models upstream ShareJS changing each inserted surrogate and normalizing line breaks", () => {
    expect(shareJsSnapshot("😀", [{ p: 2, i: "😀\r\nx\ry" }])).toBe("😀\uFFFD\uFFFD\nx\ny");
  });

  it.each([
    ["plain text", "plain paper"],
    ["first\nsecond\n", "first\nadded\nsecond\n"],
    ["中文研究", "中文實驗"],
    ["a😀b😊c", "a😀bXc"],
    ["\ufeffÅ\r\nB\r\n", "\ufeffÅ\n新\n"],
  ])("reproduces %j → %j locally", async (before, after) => {
    const { applyOtLocally, buildOtOperation } = await import("../src/backends/web/realtime/ot.js");
    for (const type of ["sharejs-text-ot", "history-ot"]) {
      expect(applyOtLocally(before, buildOtOperation(before, after, type))).toBe(after);
    }
  });
});

describe("durable Web publication", () => {
  const project = "a".repeat(24);
  const origin = "https://www.overleaf.com";
  const key = projectKey({ projectId: project, origin });
  const credential = { origin, mode: "web" as const, profile: "default", cookie: "overleaf_session2=SECRET" };
  let homeDir: string, root: string, web: MockWebTransport, state: StateStore, client: Client;
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name: "overleaf_" + name, arguments: { project, ...args } });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(result.structuredContent).toBeDefined();
    return result.structuredContent!;
  }
  const preview = async () => {
    const diff = await call("inspect", { view: "diff", direction: "publish" });
    expect(diff).toMatchObject({ changeSetId: expect.any(String), transport: "web-ot" });
    return String(diff.changeSetId);
  };
  const publish = (changeSetId: string, args = {}) => call("publish", { changeSetId, ...args });
  const pull = async () => {
    const { changeSetId } = await call("pull", { action: "preview" });
    expect(await call("pull", { action: "apply", changeSetId })).toMatchObject({ partial: false });
  };
  const edit = (path: string, data: string | Buffer) => writeFileSync(join(root, path), data);
  const posts = () => web.requests.filter(r => r.method === "POST");

  async function backendPlan() {
    const changeSetId = await preview();
    const backend = new WebBackend(web, credential, { homeDir, timeoutSec: 5 });
    const local = await scanWorkspace(homeDir, root, key);
    const remote = await backend.snapshot(project, { local });
    const changes = reconcile(state.listBaselines(key), local, remote);
    const controller = new AbortController();
    const binding = state.listBindings()[0];
    return { backend, controller, input: { remote, changes, binding, state, changeSetId, signal: controller.signal } };
  }

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), "web-publish-"));
    const config = loadConfig({ OVERLEAF_MCP_HOME: homeDir });
    state = new StateStore(config);
    web = new MockWebTransport(project);
    const credentials = new MemoryCredentialStore();
    await credentials.set(credential);
    const server = createMcpOverleafServer({ config, credentials, webTransport: web, state });
    client = new Client({ name: "vitest", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    root = String((await call("pull", { action: "materialize" })).localRoot);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    rmSync(homeDir, { recursive: true, force: true });
  });

  it("never treats a transport ACK followed by otUpdateError as success", async () => {
    edit("main.tex", "manuscript revision");
    web.otFailure = "error";
    const id = await preview();
    const result = await publish(id);
    expect(result).toMatchObject({
      error: { code: "OUTCOME_UNKNOWN", retryable: false, details: {
        operations: [{ status: "unknown", errorCode: "OUTCOME_UNKNOWN" }],
      } },
    });
    expect(await publish(id)).toEqual(result);
    expect(await publish(await preview())).toMatchObject({ error: { code: "OUTCOME_UNKNOWN" } });
    expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("hello"));
    expect(web.otRequests).toEqual(["d1"]);
    expect(posts()).toEqual([]);
  });

  it("records an unknown disconnect after transmit, with no replay even on a new call", async () => {
    edit("main.tex", "changed");
    web.otFailure = "disconnect";
    const id = await preview();
    const result = await publish(id);
    expect(result).toMatchObject({
      error: { code: "OUTCOME_UNKNOWN", retryable: false, details: { operations: [{ status: "unknown" }] } },
    });
    expect(await publish(id)).toEqual(result);
    expect(await publish(await preview())).toMatchObject({ error: { code: "OUTCOME_UNKNOWN" } });
    expect(web.otRequests).toEqual(["d1"]);
    expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("hello"));
  });

  it("journals before each write, applies the root last and advances only the verified baseline", async () => {
    edit("main.tex", "new root");
    edit("second.tex", "new chapter");
    web.otFailure = "ackError";
    web.failDoc = "d1";
    const id = await preview();
    const reader = new StateStore(loadConfig({ OVERLEAF_MCP_HOME: homeDir }));
    const observed: string[][] = [];
    web.onWrite = () => {
      const journal = reader.getChangeSet(id)?.publicationId;
      if (journal) observed.push(reader.listPublicationOps(journal).map(item => item.status));
    };
    try {
      expect(await publish(id)).toMatchObject({ error: {
        code: "PARTIAL_WRITE", retryable: false, details: { operations: [
          { path: "second.tex", status: "verified" },
          { path: "main.tex", status: "failed", errorCode: "SYNC_CONFLICT" },
        ] },
      } });
      expect(observed).toEqual([["in_flight", "pending"], ["verified", "in_flight"]]);
      expect(reader.getBaseline(key, "second.tex")).toMatchObject({ sha256: sha256("new chapter"), docVersion: 13 });
      expect(reader.getBaseline(key, "main.tex")?.sha256).toBe(sha256("hello"));
    } finally {
      reader.close();
    }
  });

  it("reports a direct backend abort after the second transmission as partial, with unknown outcome", async () => {
    edit("main.tex", "new root");
    edit("second.tex", "new text");
    const { backend, controller, input } = await backendPlan();
    let sends = 0;
    web.onWrite = () => { if (++sends === 2) controller.abort(); };
    await expect(backend.publish(input)).rejects.toMatchObject({
      code: "PARTIAL_WRITE", retryable: false, details: { operations: [
        { path: "second.tex", status: "verified" }, { path: "main.tex", status: "unknown" },
      ] },
    });
    expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("hello"));
  });

  it("caps the combined remote archive including unmanaged data before writing", async () => {
    edit("more.tex", "new chapter");
    const { backend, input } = await backendPlan();
    input.remote.uncompressedBytes = MAX_ZIP_UNCOMPRESSED_BYTES;
    await expect(backend.publish(input)).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
    expect(state.getChangeSet(input.changeSetId)?.consumedAt).toBeUndefined();
    expect(posts()).toHaveLength(0);
  });

  it("preserves an unrelated coauthor change without falsely advancing the baseline", async () => {
    web.concurrentPrefix = "coauthor\n";
    edit("main.tex", "hello edited");
    const id = await preview();
    expect(await publish(id)).toMatchObject({ status: "verified_with_concurrent_changes" });
    expect(web.main).toBe("coauthor\nhello edited");
    expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("hello"));
    expect(web.otRequests).toEqual(["d1"]);
  });

  it("refuses a recreated document even if the replacement predates preview and has identical bytes", async () => {
    web.project.rootFolder[0].docs[0]._id = web.project.rootDoc_id = "new-id";
    edit("main.tex", "changed");
    edit("figures/new.pdf", "%PDF");
    expect(await publish(await preview())).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(posts()).toEqual([]);
    expect(web.otRequests).toEqual([]);
    const pullPreview = await call("pull", { action: "preview" });
    expect(pullPreview).toMatchObject({ conflicts: [{ path: "main.tex", status: "conflict", docId: "new-id" }] });
    expect(state.getBaseline(key, "main.tex")?.docId).toBe("d1");
  });

  it("pins a changed non-root document version at preview", async () => {
    edit("second.tex", "planned");
    const id = await preview();
    web.versions.set("d2", 17);
    expect(await publish(id)).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(web.otRequests).toEqual([]);
  });

  it.each(["unknown OT", "too large", "invalid encoding", "NUL"])(
    "blocks all earlier mutations during preflight for %s, even with asset overwrite consent", async mode => {
      web.otType = mode === "unknown OT" ? "future" : "sharejs-text-ot";
      edit("figures/added.pdf", "%PDF");
      edit("main.tex", mode === "NUL" ? "bad\0text" : mode === "unknown OT" ? "edited" : mode === "too large"
        ? "字".repeat(Math.ceil(MAX_OT_DOC_BYTES / 3)) : Buffer.from([0xff]));
      const id = await preview();
      expect(await publish(id, { allowAssetOverwrite: true })).toMatchObject({
        error: { code: mode === "too large" ? "OUTPUT_LIMIT_EXCEEDED" : "UNSUPPORTED_OT_FORMAT" },
      });
      expect(state.getChangeSet(id)?.consumedAt).toBeUndefined();
      expect(posts()).toEqual([]);
      expect(web.otRequests).toEqual([]);
    });

  it("uses OT for an editable document named like a binary even with explicit overwrite consent", async () => {
    web.project.rootFolder[0].docs[0].name = "editable.pdf";
    await pull();
    edit("editable.pdf", "paper revision");
    expect(await publish(await preview(), { allowAssetOverwrite: true })).toMatchObject({ status: "verified" });
    expect(posts()).toEqual([]);
    expect(web.otRequests).toEqual(["d1"]);
    expect(web.main).toBe("paper revision");
  });

  it("requires explicit consent for a remote binary even if its extension suggests local text", async () => {
    web.project.rootFolder[0].folders[0].fileRefs[0].name = "rows.csv";
    web.assets.clear();
    web.assets.set("figures/rows.csv", Buffer.from("1,2"));
    await pull();
    edit("figures/rows.csv", "3,4");
    const id = await preview();
    expect(await publish(id)).toMatchObject({ error: { code: "POLICY_DENIED" } });
    expect(await publish(id, { allowAssetOverwrite: true })).toMatchObject({ status: "verified" });
    expect(web.assets.get("figures/rows.csv")).toEqual(Buffer.from("3,4"));
  });

  it("rejects a new directory that would replace an ignored remote document", async () => {
    web.project.rootFolder[0].docs.push({ _id: "ignored", name: "debug.log" });
    mkdirSync(join(root, "debug.log"));
    edit("debug.log/new.tex", "paper");
    expect(await publish(await preview())).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(posts()).toEqual([]);
  });

  it("detects a stale binary before any folder is created", async () => {
    mkdirSync(join(root, "new"));
    edit("new/main.tex", "paper");
    edit("figures/image.pdf", "%PDF-revision");
    const id = await preview();
    const request = web.request.bind(web);
    vi.spyOn(web, "request").mockImplementation(async req => {
      const response = await request(req);
      if (req.path.endsWith("/file/f1")) response.body = Buffer.from("concurrent binary");
      return response;
    });
    expect(await publish(id, { allowAssetOverwrite: true })).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(posts()).toEqual([]);
  });

  it("rechecks a new asset name just before upload if an editable document appears after preflight", async () => {
    edit("figures/next.pdf", "%PDF-new");
    const id = await preview();
    const request = web.request.bind(web);
    vi.spyOn(web, "request").mockImplementation(async req => {
      if (req.path === "/project") {
        web.project.rootFolder[0].folders[0].docs.push({ _id: "late", name: "next.pdf" });
      }
      return request(req);
    });
    expect(await publish(id, { allowAssetOverwrite: true })).toMatchObject({ error: { code: "POLICY_DENIED" } });
    expect(posts()).toHaveLength(0);
  });

  it("does not trust a 2xx upload with changed readback bytes and marks remaining files skipped", async () => {
    edit("figures/next.pdf", "%PDF-original");
    edit("main.tex", "paper revision");
    const request = web.request.bind(web);
    vi.spyOn(web, "request").mockImplementation(async req => {
      const response = await request(req);
      if (req.path.endsWith("/file/f2")) response.body = Buffer.from("wrong bytes");
      return response;
    });
    const id = await preview();
    const result = await publish(id);
    expect(result).toMatchObject({ error: {
      code: "OUTCOME_UNKNOWN", retryable: false, details: { operations: [
        { kind: "upload_asset", status: "unknown" }, { kind: "update_doc", status: "skipped" },
      ] },
    } });
    expect(await publish(id)).toEqual(result);
    expect(posts()).toHaveLength(1);
    expect(state.getBaseline(key, "figures/next.pdf")).toBeUndefined();
    expect(web.otRequests).toEqual([]);
    // The ZIP matches local bytes, but the live file still disagrees.
    expect(await call("pull", { action: "preview" })).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(state.recoveryOperations(key)).toMatchObject([{ path: "figures/next.pdf" }]);
    vi.mocked(web.request).mockRestore();
    await pull();
    expect(state.recoveryOperations(key)).toHaveLength(0);
    expect(state.getBaseline(key, "figures/next.pdf")?.sha256).toBe(sha256("%PDF-original"));
  });

  it("requires explicit overwrite for an existing asset and verifies the exact bytes before advancing", async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
    edit("figures/image.pdf", bytes);
    const id = await preview();
    expect(await publish(id)).toMatchObject({
      error: { code: "POLICY_DENIED", nextAction: expect.stringContaining("figures/image-v2.pdf") },
    });
    expect(posts()).toEqual([]);
    expect(await publish(id, { allowAssetOverwrite: true })).toMatchObject({
      status: "verified", operations: [{ path: "figures/image.pdf", kind: "upload_asset", status: "verified" }],
    });
    expect(web.assets.get("figures/image.pdf")).toEqual(bytes);
    expect(state.getBaseline(key, "figures/image.pdf")).toMatchObject({ sha256: sha256(bytes), fileId: "f2" });
  });

  it("creates folders, uploads a unique asset, creates and populates an empty doc, then edits references", async () => {
    mkdirSync(join(root, "chapters"));
    const body = "\uFEFF漢字\r\n\\includegraphics{figures/new}";
    edit("chapters/new.tex", body);
    edit("figures/new.pdf", "%PDF");
    edit("second.tex", "second revision");
    edit("main.tex", "\\input{chapters/new}");
    const id = await preview();
    const result = await publish(id);
    expect(result).toMatchObject({
      status: "verified", operations: [
        { kind: "create_folder", path: "chapters" },
        { kind: "upload_asset", path: "figures/new.pdf" },
        { kind: "create_doc", path: "chapters/new.tex" },
        { kind: "update_doc", path: "chapters/new.tex" },
        { kind: "update_doc", path: "second.tex" },
        { kind: "update_doc", path: "main.tex" },
      ],
    });
    expect(posts().every(r => r.headers?.["X-CSRF-Token"] === "proof")).toBe(true);
    expect(state.getBaseline(key, "chapters/new.tex")).toMatchObject({ sha256: sha256(body.replace("\r\n", "\n")), docVersion: 13 });
    expect((await call("inspect", { view: "diff" })).changes).toEqual([]);
    expect(await publish(id)).toEqual(result);
    expect(posts()).toHaveLength(3);
    expect(web.otRequests).toHaveLength(3);
  });

  it("recovers a verified empty creation after populate fails without repeating the creation", async () => {
    edit("added.tex", "new text");
    web.otFailure = "ackError";
    expect(await publish(await preview())).toMatchObject({ error: {
      code: "PARTIAL_WRITE", details: { operations: [
        { kind: "create_doc", status: "verified" }, { kind: "update_doc", status: "failed" },
      ] },
    } });
    expect(state.getBaseline(key, "added.tex")).toMatchObject({ sha256: sha256(""), docVersion: 12 });
    web.otFailure = undefined;
    expect(await publish(await preview())).toMatchObject({ status: "verified" });
    expect(posts()).toHaveLength(1);
  });

  it("does not transmit while a crashed writer has an unresolved in-flight mutation", async () => {
    edit("main.tex", "changed");
    const { publicationId } = state.createPublication(await preview(), [{ path: "main.tex", kind: "update_doc" }]);
    state.updatePublicationOp(publicationId, 0, "in_flight");
    expect(await publish(await preview())).toMatchObject({ error: { code: "OUTCOME_UNKNOWN", retryable: false } });
    expect(web.otRequests).toEqual([]);
  });

  it.each(["comments", "changes"] as const)("reports live %s even without HTTP threads and replays the warning", async field => {
    web.commentsStatus = 404;
    web.review = { comments: [], changes: [], [field]: [{ op: { p: 0 } }] };
    edit("second.tex", "new chapter");
    const diff = await call("inspect", { view: "diff" });
    expect(diff).toMatchObject({
      reviewMetadata: { atRisk: true, paths: ["second.tex"], coverage: "complete" },
      warnings: ["REVIEW_METADATA_AT_RISK"],
    });
    const result = await publish(String(diff.changeSetId));
    expect(result).toMatchObject({ status: "verified", warnings: ["REVIEW_METADATA_AT_RISK"] });
    web.review = { comments: [], changes: [] };
    expect(await publish(String(diff.changeSetId))).toEqual(result);
  });

  it.each(["warn", "protect"] as const)("revalidates %s when a tracked change appears after preflight", async reviewPolicy => {
    state.saveBinding({ ...state.listBindings()[0], reviewPolicy });
    web.review = { comments: [], changes: [] };
    edit("main.tex", "revised root");
    edit("second.tex", "revised chapter");
    const diff = await call("inspect", { view: "diff" });
    expect(diff).toMatchObject({ reviewMetadata: { atRisk: false } });
    web.onWrite = () => { web.review = { comments: [], changes: [{ op: { p: 1, i: "e" } }] }; };
    const result = await publish(String(diff.changeSetId));
    if (reviewPolicy === "protect") {
      expect(result).toMatchObject({ error: { code: "PARTIAL_WRITE", details: {
        operations: [{ status: "verified" }, { status: "failed", errorCode: "REVIEW_METADATA_AT_RISK" }],
      } } });
      expect(web.otRequests).toEqual(["d2"]);
    } else {
      expect(result).toMatchObject({ status: "verified", warnings: ["REVIEW_METADATA_AT_RISK"] });
      expect(await publish(String(diff.changeSetId))).toEqual(result);
    }
  });

  it("discloses incomplete live review coverage and fails closed under protection", async () => {
    state.saveBinding({ ...state.listBindings()[0], reviewPolicy: "protect" });
    web.review = { comments: [], changes: null };
    edit("main.tex", "edited");
    const diff = await call("inspect", { view: "diff" });
    expect(diff).toMatchObject({
      reviewMetadata: { atRisk: null, coverage: "partial" }, warnings: ["REVIEW_METADATA_AT_RISK"],
    });
    expect(await publish(String(diff.changeSetId))).toMatchObject({ error: { code: "REVIEW_METADATA_AT_RISK" } });
    expect(web.otRequests).toEqual([]);
  });

  it("allows supplementary characters in untracked History OT and verifies the canonical text", async () => {
    web.historyOt = true;
    edit("main.tex", "A😀\r\nparagraph\r");
    expect(await publish(await preview())).toMatchObject({ status: "verified" });
    expect(web.main).toBe("A😀\nparagraph\n");
    expect((await call("inspect", { view: "diff" })).changes).toEqual([]);
  });

  it("compares History OT against the ZIP without hidden deletions and refuses edits", async () => {
    web.historyOt = true;
    web.liveMain = "heXXllYo";
    web.review = { comments: [], changes: [
      { range: { pos: 6, length: 1 }, tracking: { type: "delete" } },
      { range: { pos: 2, length: 2 }, tracking: { type: "delete" } },
    ] };
    edit("main.tex", "hello!");
    const diff = await call("inspect", { view: "diff" });
    expect(diff).toMatchObject({
      reviewMetadata: { atRisk: true, paths: ["main.tex"] },
      changes: [{ status: "outgoing", remoteHash: sha256("hello") }],
    });
    expect(await publish(String(diff.changeSetId))).toMatchObject({ error: { code: "UNSUPPORTED_OT_FORMAT" } });
    expect(web.otRequests).toEqual([]);
    web.liveMain = "heXXllYz";
    expect(await call("inspect", { view: "diff" })).toMatchObject({ error: { code: "STALE_BASE" } });
  });

  it("compares, writes, verifies and re-scans canonical LF text without modifying local CRLF", async () => {
    edit("main.tex", "one\r\ntwo\rthree\r\n");
    expect(await publish(await preview())).toMatchObject({ status: "verified" });
    expect(web.main).toBe("one\ntwo\nthree\n");
    expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256(web.main));
    web.main = "one\r\ntwo\rthree\r\n";
    expect((await call("inspect", { view: "diff" })).changes).toEqual([]);
    expect(await call("status", {})).toMatchObject({ sync: { localDiverged: false } });
  });

  it.each(["main.tex", "new.tex"])("blocks ShareJS sanitization in %s before any mutation", async path => {
    edit(path, "hello😀");
    edit("figures/new.pdf", "%PDF");
    const id = await preview();
    expect(await publish(id)).toMatchObject({ error: {
      code: "UNSUPPORTED_OT_FORMAT", message: expect.stringMatching(/ShareJS.*sanitiz/i),
    } });
    expect(state.getChangeSet(id)?.consumedAt).toBeUndefined();
    expect(web.otRequests).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it("surfaces unconditional upload replacement risk on preview, receipt and replay", async () => {
    edit("figures/new.pdf", "%PDF-v2");
    const diff = await call("inspect", { view: "diff" });
    const risk = { assetUploadRisk: {
      paths: ["figures/new.pdf"], message: expect.stringMatching(/concurrent.*versioned/i),
    }, warnings: ["ASSET_UPLOAD_RISK"] };
    expect(diff).toMatchObject(risk);
    const result = await publish(String(diff.changeSetId));
    expect(result).toMatchObject({ status: "verified", ...risk });
    expect(await publish(String(diff.changeSetId))).toEqual(result);
  });

  it("uses a bounded number of joined projects and a separate reader for a publication batch", async () => {
    const broadcast = web.broadcast;
    web.broadcast = (...args) => { setImmediate(() => broadcast(...args)); };
    for (let i = 0; i < 12; i++) {
      edit("figures/plot-" + i + ".pdf", "%PDF" + i);
      edit("chapter-" + i + ".tex", "body " + i);
    }
    const id = await preview();
    const before = web.sockets.length;
    expect(await publish(id)).toMatchObject({ status: "verified" });
    expect(web.sockets.length - before).toBeLessThanOrEqual(5);
    expect(web.closed).toBe(web.sockets.length);
    expect(web.otRequests).toHaveLength(12);
    const readers = new Set(), writers = new Set();
    for (const doc of web.otRequests) {
      const [creation, writer, reader] = web.docSockets.get(doc)!;
      expect(creation).toBe(writer);
      expect(reader).toBeDefined();
      expect(reader).not.toBe(writer);
      writers.add(writer);
      readers.add(reader);
    }
    expect(writers.size).toBe(1);
    expect(readers.size).toBe(1);
  });

  it("refreshes the tree on a mismatched creation event instead of trusting POST success", async () => {
    edit("figures/new.pdf", "%PDF-v2");
    const broadcast = web.broadcast;
    web.broadcast = (name, parent, entity) => {
      if (name === "reciveNewFile") {
        web.project.rootFolder[0].folders[0].fileRefs.pop();
        broadcast(name, "other-folder", entity);
      }
    };
    const result = await publish(await preview());
    expect(result).toMatchObject({ error: {
      code: "OUTCOME_UNKNOWN", details: { assetUploadRisk: { paths: ["figures/new.pdf"] } },
    } });
    expect(state.getBaseline(key, "figures/new.pdf")).toBeUndefined();
  });

  it("identifies old CE ShareJS on preflight and populates a new document", async () => {
    web.omitOtType = true;
    edit("new.tex", "old deployment");
    expect(await publish(await preview())).toMatchObject({ status: "verified" });
    expect(state.getBaseline(key, "new.tex")).toMatchObject({ otType: "sharejs-text-ot", sha256: sha256("old deployment") });
  });

  it("refuses an unknown project OT format before creating a new document", async () => {
    web.otType = "unknown";
    edit("new.tex", "unsupported");
    expect(await publish(await preview())).toMatchObject({ error: { code: "UNSUPPORTED_OT_FORMAT" } });
    expect(posts()).toHaveLength(0);
  });
});
