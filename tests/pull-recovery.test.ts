import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { link, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureWorkspace } from "../src/backends/local/workspace.js";
import { loadConfig } from "../src/config.js";
import { MemoryCredentialStore } from "../src/overleaf/credentials.js";
import { projectKey } from "../src/overleaf/project-resolver.js";
import { applyIncoming, reconcile, recoverPull } from "../src/overleaf/reconcile.js";
import { createSnapshot, scanWorkspace, sha256, storeBlob } from "../src/overleaf/snapshot.js";
import { StateStore } from "../src/overleaf/state-store.js";
import type { ProjectBinding } from "../src/overleaf/types.js";
import { createMcpOverleafServer } from "../src/server.js";
import { MockWebTransport } from "./fixtures/web.js";

vi.mock(import("node:fs/promises"), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, unlink: vi.fn(fs.unlink), link: vi.fn(fs.link) };
});

const binding: ProjectBinding = {
  origin: "https://www.overleaf.com", projectId: "a".repeat(24), profile: "default", alias: "draft",
  workspaceId: "paper", reviewPolicy: "warn", syncBackend: "web", roots: [], include: [], exclude: [],
};
const key = projectKey(binding);
let home: string, root: string, target: string, state: StateStore;
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "pull-journal-"));
  root = await ensureWorkspace(home, binding.workspaceId);
  target = join(root, "main.tex");
  state = new StateStore(loadConfig({ OVERLEAF_MCP_HOME: home }));
  state.saveBinding(binding);
});
afterEach(() => {
  vi.restoreAllMocks();
  state.close();
  rmSync(home, { recursive: true, force: true });
});

async function prepare() {
  writeFileSync(target, "old\r\ntext\r");
  const base = [{ path: "main.tex", kind: "doc" as const, sha256: sha256("old\ntext\n") }];
  state.recordPull(binding, "main.tex", base, []);
  const local = await scanWorkspace(home, root, key);
  const remote = createSnapshot(key, "web", [{
    ...base[0], sha256: await storeBlob(home, Buffer.from("new")), docId: "d1", docVersion: 8,
  }]);
  return { base, local, changes: reconcile(base, local, remote) };
}

it("compares CRLF and CR as LF only for Web text, then guards the replacement by the raw hash", async () => {
  const { base, local, changes } = await prepare();
  expect(reconcile(base, local, createSnapshot(key, "web", base))[0].status).toBe("converged");
  expect(reconcile(base, local, createSnapshot(key, "git", base))[0].status).toBe("outgoing");
  const asset = [{ ...base[0], kind: "file" as const }];
  expect(reconcile(asset, local, createSnapshot(key, "web", asset))[0].status).toBe("outgoing");
  expect(changes[0].status).toBe("incoming");
  writeFileSync(target, "old\ntext\n");
  const result = await applyIncoming(home, root, changes, undefined, { state, binding });
  expect(result.failed).toEqual([{ path: "main.tex", code: "STALE_BASE" }]);
  expect(readFileSync(target, "utf8")).toBe("old\ntext\n");
});

async function interruptCleanup() {
  const { changes } = await prepare();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const mock = vi.mocked(unlink).mockImplementation(async name => {
    if (basename(String(name)) === "incoming") throw Object.assign(new Error("busy"), { code: "EBUSY" });
    await fs.unlink(name);
  });
  const result = await applyIncoming(home, root, changes, undefined, { state, binding });
  mock.mockRestore();
  const [intent] = state.pendingPull(binding);
  const recoveryPath = join(root, intent.stage);
  expect(result).toMatchObject({
    applied: [], partial: true, failed: [{ path: "main.tex", code: "PARTIAL_WRITE", recoveryPath }],
  });
  expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("old\ntext\n"));
  expect(statSync(target).nlink).toBe(2);
  expect(() => state.removeBinding(binding.alias)).toThrow(expect.objectContaining({ code: "PARTIAL_WRITE" }));
  return recoveryPath;
}

it("reports failed hard-link cleanup and recovers it without weakening regular workspace scans", async () => {
  await interruptCleanup();
  await expect(scanWorkspace(home, root, key)).rejects.toMatchObject({ code: "INVALID_PATH" });
  await recoverPull(root, { state, binding });
  expect(state.pendingPull(binding)).toEqual([]);
  expect(state.getBaseline(key, "main.tex")).toMatchObject({ sha256: sha256("new"), docVersion: 8 });
  expect(statSync(target).nlink).toBe(1);
  expect((await scanWorkspace(home, root, key)).entries).toHaveLength(1);
});

it.each(["identity", "content"])("preserves the previous version on a recovery %s mismatch", async mismatch => {
  const dir = await interruptCleanup();
  if (mismatch === "identity") {
    writeFileSync(join(root, "editor"), "new");
    renameSync(join(root, "editor"), target);
  } else {
    writeFileSync(target, "changed");
  }
  await expect(recoverPull(root, { state, binding })).rejects.toMatchObject({
    code: "PARTIAL_WRITE", details: { recoveryPath: dir },
  });
  expect(readFileSync(target, "utf8")).toBe(mismatch === "identity" ? "new" : "changed");
  expect(readFileSync(join(dir, "previous"), "utf8")).toBe("old\r\ntext\r");
  expect(state.pendingPull(binding)).toHaveLength(1);
  expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("old\ntext\n"));
});

it("cancels at a file boundary and advances only the completed part of the pull", async () => {
  const signal = new AbortController();
  const changes = reconcile([], await scanWorkspace(home, root, key), createSnapshot(key, "web",
    ["a.tex", "b.tex"].map(path => ({ path, kind: "doc", sha256: sha256("text") }))));
  await storeBlob(home, Buffer.from("text"));
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(link).mockImplementationOnce(async (from, to) => {
    await fs.link(from, to);
    signal.abort();
  });
  expect(await applyIncoming(home, root, changes, signal.signal, { state, binding })).toMatchObject({
    applied: ["a.tex"], skipped: ["b.tex"], partial: true, cancelled: true, failed: [],
  });
  expect(state.listBaselines(key).map(e => e.path)).toEqual(["a.tex"]);
  expect((await scanWorkspace(home, root, key)).entries.map(e => e.path)).toEqual(["a.tex"]);
});

it("waits for a running writer even when close and peer disconnect race", async () => {
  const config = loadConfig({ OVERLEAF_MCP_HOME: home });
  const credentials = new MemoryCredentialStore();
  await credentials.set({ origin: binding.origin, profile: binding.profile, mode: "web", cookie: "overleaf_session2=test" });
  const close = vi.spyOn(state, "close");
  const server = createMcpOverleafServer({ config, state, credentials, webTransport: new MockWebTransport() });
  const client = new Client({ name: "drain", version: "1" });
  const [one, two] = InMemoryTransport.createLinkedPair();
  await server.connect(one);
  await client.connect(two);
  const other = new StateStore(config);
  const gate = Promise.withResolvers<void>(), writing = Promise.withResolvers<void>();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(link).mockImplementationOnce(async (from, to) => {
    await fs.link(from, to);
    writing.resolve();
    await gate.promise;
  });
  const call = client.callTool({ name: "overleaf_pull", arguments: { project: "draft", action: "materialize" } })
    .catch(() => undefined);
  try {
    await writing.promise;
    const closing = server.close();
    await client.close();
    expect(close).not.toHaveBeenCalled();
    expect(() => other.acquireProjectLock(binding)).toThrow(expect.objectContaining({ code: "PROJECT_BUSY" }));
    gate.resolve();
    await closing;
    await call;
    expect(close).toHaveBeenCalledTimes(1);
    expect(other.listBaselines(key).map(e => e.path)).toEqual(["figures/image.pdf"]);
    expect(other.pendingPull(binding)).toEqual([]);
    other.acquireProjectLock(binding)();
  } finally {
    gate.resolve();
    await server.close();
    other.close();
  }
});

it("cancels shared capability probes before waiting for overleaf_status to finish", async () => {
  const config = loadConfig({ OVERLEAF_MCP_HOME: home });
  const started = Promise.withResolvers<AbortSignal>();
  const server = createMcpOverleafServer({
    config, state, credentials: new MemoryCredentialStore(),
    probeTool: (_tool, _args, signal) => new Promise(resolve => {
      started.resolve(signal);
      signal.addEventListener("abort", () => resolve(false), { once: true });
    }),
  });
  const client = new Client({ name: "probe-shutdown", version: "1" });
  const [one, two] = InMemoryTransport.createLinkedPair();
  await server.connect(one);
  await client.connect(two);
  const call = client.callTool({ name: "overleaf_status", arguments: {} }).catch(() => undefined);
  const probeSignal = await started.promise;
  const closing = server.close();
  expect(probeSignal.aborted).toBe(true);
  await closing;
  await call;
});

it("reserves the project for the first materialization until its pull intent is resolved", async () => {
  const alternate = { ...binding, alias: "alternate", workspaceId: "other" };
  const otherRoot = { ...binding, alias: "external", localRoot: join(home, "different") };
  state.saveBinding(alternate);
  state.saveBinding(otherRoot);
  const intent = {
    path: "paper.tex", stage: ".mcp-to-overleaf-pull-case", stageId: "1:2", incomingId: "1:3",
    remote: { path: "paper.tex", kind: "doc" as const, sha256: sha256("incoming") },
  };
  state.beginPullFile(binding, intent);
  expect(state.getWorkspaceSync(key)).toBeUndefined();
  for (const other of [alternate, otherRoot]) {
    const blocked = expect.objectContaining({ code: "WORKSPACE_BUSY" });
    expect(() => state.assertWorkspaceAvailable(other)).toThrow(blocked);
    expect(() => state.recordPull(other, undefined, [], [])).toThrow(blocked);
    expect(() => state.beginPullFile(other, { ...intent, path: "different.tex" })).toThrow(blocked);
    await expect(recoverPull(root, { state, binding: other })).rejects.toMatchObject({ code: "WORKSPACE_BUSY" });
  }
  expect(state.getWorkspaceSync(key)).toBeUndefined();
  expect(state.pendingPull(binding)).toEqual([intent]);
});

it("retains the incoming bytes and intent if both target and displaced original disappear", async () => {
  const dir = await interruptCleanup();
  renameSync(target, join(root, "missing-target"));
  renameSync(join(dir, "previous"), join(root, "missing-original"));
  await expect(recoverPull(root, { state, binding })).rejects.toMatchObject({
    code: "PARTIAL_WRITE", details: { recoveryPath: dir },
  });
  expect(state.pendingPull(binding)).toHaveLength(1);
  expect(readFileSync(join(dir, "incoming"), "utf8")).toBe("new");
  expect(state.getBaseline(key, "main.tex")?.sha256).toBe(sha256("old\ntext\n"));
});
