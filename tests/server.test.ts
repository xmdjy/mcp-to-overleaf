import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { MemoryCredentialStore } from "../src/overleaf/credentials.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import type { WebRequest, WebTransport } from "../src/backends/web/transport.js";
import { createMcpOverleafServer } from "../src/server.js";
import { runCli } from "../src/cli/index.js";
import * as processRunner from "../src/utils/process-runner.js";
import { MockWebTransport } from "./fixtures/web.js";
import { bareRemote, git } from "./fixtures/git.js";
import { formatErrorResult } from "../src/tools/shared.js";

const projectId = "abcdef0123456789abcdef01";
const origin = "https://www.overleaf.com";
const ref = { origin, profile: "lab", mode: "web" as const };
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "overleaf-server-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe("MCP discovery", () => {
  const probe = vi.fn(async (tool: string) => ["git", "latexmk"].includes(tool));
  const calls: WebRequest[] = [];
  const webTransport: WebTransport = {
    async request(req) {
      calls.push(req);
      if (req.headers?.Cookie !== "overleaf_session2=SECRET")
        throw new OverleafMcpError("AUTH_EXPIRED", "Login required.");
      const content =
        req.path === "/project"
          ? '<meta name="ol-csrfToken" content="SECRET">'
          : JSON.stringify({
              projects: [{ id: projectId, name: "My paper", accessLevel: "owner", token: "SECRET" }],
            });
      return { status: 200, headers: new Headers(), body: Buffer.from(content) };
    },
  };
  let client: Client, credentials: MemoryCredentialStore, state: StateStore;
  let close: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    probe.mockClear();
    calls.length = 0;
    const config = loadConfig({ OVERLEAF_MCP_HOME: home });
    state = new StateStore(config);
    close = vi.spyOn(state, "close");
    state.saveBinding({
      origin,
      projectId,
      alias: "paper",
      workspaceId: "test",
      profile: "lab",
      syncBackend: "web",
      reviewPolicy: "protect",
      roots: [],
      include: [],
      exclude: [],
    });
    credentials = new MemoryCredentialStore();
    await credentials.set({ ...ref, cookie: "overleaf_session2=SECRET" });
    const server = createMcpOverleafServer({ config, state, credentials, webTransport, probeTool: probe });
    client = new Client({ name: "vitest", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
  });
  afterEach(async () => {
    await client.close();
  });

  it("exposes all six tools with publish as the only destructive action", async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual([
      "overleaf_artifact", "overleaf_build", "overleaf_inspect", "overleaf_publish", "overleaf_pull", "overleaf_status",
    ]);
    for (const tool of tools)
      expect(tool.annotations).toMatchObject({
        readOnlyHint: !["overleaf_pull", "overleaf_build", "overleaf_publish"].includes(tool.name),
        destructiveHint: tool.name === "overleaf_publish",
        idempotentHint: !["overleaf_pull", "overleaf_build", "overleaf_publish"].includes(tool.name),
        openWorldHint: tool.name !== "overleaf_artifact",
      });
    const schema = tools.find(t => t.name === "overleaf_inspect")!.inputSchema;
    expect(Object.keys(schema.properties!).sort()).toEqual(
      [
        "view",
        "project",
        "query",
        "path",
        "root",
        "startLine",
        "endLine",
        "direction",
        "status",
        "includeContext",
        "depth",
        "limit",
        "profile",
      ].sort(),
    );
    expect(schema.properties?.view).toMatchObject({
      enum: ["projects", "tree", "outline", "source", "references", "checks", "comments", "diff"],
    });
    expect(probe).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    await client.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent probes, honors refresh and reports project-specific prerequisites", async () => {
    const status = (refresh = false) =>
      client.callTool({ name: "overleaf_status", arguments: { project: "paper", refresh } });
    const [response] = await Promise.all([status(), status()]);
    expect(response.structuredContent).toMatchObject({
      profile: "lab",
      origin,
      auth: { web: "verified", git: "unconfigured" },
      project: { projectId, syncBackend: "web" },
      local: { git: true, latexmk: true, tectonic: false },
      compile: { remote: true, latexmk: true, docker: false },
    });
    expect(JSON.stringify(response)).not.toContain("SECRET");
    expect(probe).toHaveBeenCalledTimes(7);
    expect(calls.filter(c => c.path === "/project")).toHaveLength(1);
    await status();
    expect(probe).toHaveBeenCalledTimes(7);
    await status(true);
    expect(probe).toHaveBeenCalledTimes(14);
  });

  it("returns project metadata and progress through the real SDK without echoing secrets", async () => {
    const progress = vi.fn();
    const result = await client.callTool(
      {
        name: "overleaf_inspect",
        arguments: {
          view: "projects",
          profile: "lab",
          query: "PAPER",
          limit: 1,
        },
      },
      undefined,
      { onprogress: progress },
    );
    expect(result.structuredContent).toMatchObject({ projects: [{ projectId, name: "My paper" }] });
    expect(result.content).toEqual([
      expect.objectContaining({ type: "text", text: expect.stringContaining("My paper") }),
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(progress).toHaveBeenCalled();
    expect(calls.map(req => req.path)).toEqual(["/project", "/api/project"]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("renders missing credentials and deferred views as structured, actionable errors", async () => {
    for (const [view, code] of [
      ["projects", "AUTH_REQUIRED"],
      ["outline", "CAPABILITY_UNAVAILABLE"],
      ["diff", "INVALID_ARGS"],
    ]) {
      const result = await client.callTool({ name: "overleaf_inspect", arguments: { view } });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: { code, nextAction: expect.any(String) } },
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("does not echo invalid tool arguments or secret field names", async () => {
    for (const args of [
      { view: "Cookie: SECRET" },
      { view: "projects", direction: "SECRET" },
      { view: "projects", SECRET: true },
    ]) {
      const result = await client.callTool({ name: "overleaf_inspect", arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("SECRET");
    }
  });

  it("does not claim local access after a binding falls outside the allowed roots", async () => {
    state.saveBinding({ ...state.getBinding("paper")!, localRoot: home });
    const result = await client.callTool({ name: "overleaf_status", arguments: { project: "paper" } });
    expect(result.structuredContent).toMatchObject({ source: { local: false } });
  });

  it("rechecks the allowlist before consulting credentials", async () => {
    const response = await client.callTool({
      name: "overleaf_status",
      arguments: { project: "https://evil.example/project/" + projectId },
    });
    expect(response.structuredContent).toMatchObject({ error: { code: "POLICY_DENIED" } });
    expect(calls).toHaveLength(0);
  });
});

it("keeps a Server Pro Git preview on its origin and profile when apply omits both", async () => {
  const gitOrigin = "https://overleaf.example";
  const config = loadConfig({
    OVERLEAF_MCP_HOME: join(home, "private"), OVERLEAF_MCP_ALLOWED_ORIGINS: [origin, gitOrigin].join(","),
  });
  const credentials = new MemoryCredentialStore();
  const web = new MockWebTransport(projectId);
  const state = new StateStore(config);
  await credentials.set({ origin: gitOrigin, profile: "lab", mode: "git", token: "SECRET" });
  await credentials.set({ ...ref, cookie: "overleaf_session2=SECRET" });
  const server = createMcpOverleafServer({
    config, state, credentials, webTransport: web, gitRemote: bareRemote(home),
  });
  const client = new Client({ name: "vitest", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const pull = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "overleaf_pull", arguments: { project: projectId, ...args } });
    return CallToolResultSchema.parse(result).structuredContent!;
  };
  try {
    const preview = await pull({ action: "preview", syncBackend: "git", profile: "lab" });
    expect(preview).toMatchObject({ transport: "git", changeSetId: expect.any(String) });
    expect(await pull({ action: "apply", changeSetId: preview.changeSetId })).toMatchObject({ backend: "git" });
    expect(state.listBindings()).toMatchObject([{ origin: gitOrigin, profile: "lab", syncBackend: "git" }]);
    expect(web.requests).toHaveLength(0);
  } finally {
    await client.close();
  }
}, 15000);

it("pins Git previews and refreshes to the mirror while keeping Web compile and backend switching independent", async () => {
  const config = loadConfig({ OVERLEAF_MCP_HOME: join(home, "private") });
  const credentials = new MemoryCredentialStore();
  const web = new MockWebTransport(projectId);
  const files = { "main.tex": "hello", "second.tex": "world", "figures/image.pdf": "%PDF-image" };
  const remote = bareRemote(home, files);
  const state = new StateStore(config);
  await credentials.set({ origin, profile: "default", mode: "git", token: "SECRET" });
  const server = createMcpOverleafServer({
    config, state, credentials, webTransport: web, gitRemote: remote, probeTool: async tool => tool === "git",
  });
  const client = new Client({ name: "vitest", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: "overleaf_" + name, arguments: { project: projectId, ...args } });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    return CallToolResultSchema.parse(result).structuredContent!;
  };
  try {
    const preview = await call("pull", { action: "preview", syncBackend: "git" });
    expect(preview).toMatchObject({ transport: "git" });
    const apply = { action: "apply", changeSetId: preview.changeSetId };
    expect(await call("pull", { ...apply, syncBackend: "web" })).toMatchObject({ error: { code: "INVALID_ARGS" } });
    const { localRoot } = await call("pull", apply);
    const file = join(String(localRoot), "main.tex");
    writeFileSync(file, "Git manuscript");
    expect(await call("status", { refresh: true })).toMatchObject({
      auth: { git: "configured", web: "unconfigured" }, sync: { outgoing: 1, incoming: 0 },
    });
    expect(await call("inspect", { view: "tree" })).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ path: "main.tex" })]),
    });
    const { changeSetId } = await call("inspect", { view: "diff" });
    expect(web.requests).toHaveLength(0);
    await credentials.set({ ...ref, profile: "default", cookie: "overleaf_session2=SECRET" });
    const published = await call("publish", { changeSetId, commitMessage: "Revise" });
    expect(published).toMatchObject({ transport: "git", status: "verified" });
    expect(git(remote, "show", "HEAD:main.tex")).toBe("Git manuscript");
    expect(await call("publish", { changeSetId })).toEqual(published);
    expect(git(remote, "rev-list", "--count", "HEAD")).toBe("2");
    expect(web.requests).toHaveLength(0);
    web.main = "Git manuscript";
    expect(await call("build", { target: "remote" })).toMatchObject({ status: "success" });
    expect(state.listBindings()[0].syncBackend).toBe("git");
    writeFileSync(file, "next edit");
    const old = await call("inspect", { view: "diff" });
    const switching = await call("pull", { action: "preview", syncBackend: "web" });
    expect(switching).toMatchObject({ conflicts: [{ path: "main.tex", status: "first_association_conflict" }] });
    expect(state.listBindings()[0].syncBackend).toBe("git");
    writeFileSync(file, web.main);
    const clean = await call("pull", { action: "preview", syncBackend: "web" });
    expect(await call("pull", { action: "apply", changeSetId: clean.changeSetId })).toMatchObject({ backend: "web" });
    expect(state.listBindings()[0].syncBackend).toBe("web");
    expect(await call("publish", { changeSetId: old.changeSetId })).toMatchObject({ error: { code: "CHANGESET_EXPIRED" } });
    expect(await call("publish", { changeSetId })).toEqual(published);
    expect(web.otRequests).toEqual([]);
  } finally {
    await client.close();
  }
}, 30000);

it("sanitizes both error channels including nested details", () => {
  const result = formatErrorResult(
    new OverleafMcpError("PARTIAL_WRITE", "Cookie: foo=SECRET", {
      details: { token: "SECRET" },
      nextAction: "inspect",
      suggestedArgs: { view: "diff" },
    }),
  );
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(result.structuredContent).toMatchObject({
    error: { retryable: false, nextAction: "inspect", suggestedArgs: { view: "diff" } },
  });
});

it("supports CLI binding, listing and removal without touching the local manuscript", async () => {
  const env = { OVERLEAF_MCP_HOME: home, OVERLEAF_MCP_ALLOWED_ROOTS: process.cwd() };
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runCli(
    [
      "projects",
      "add",
      "paper",
      origin + "/project/" + projectId,
      "--local-root",
      process.cwd(),
      "--review-policy",
      "protect",
      "--sync-backend",
      "git",
      "--root",
      "main.tex",
    ],
    env,
  );
  await runCli(["projects", "--bindings", "--json"], env);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject([
    {
      alias: "paper",
      projectId,
      origin,
      syncBackend: "git",
      reviewPolicy: "protect",
      roots: ["main.tex"],
    },
  ]);
  await runCli(["projects", "remove", "paper"], env);
  await runCli(["projects", "--bindings", "--json"], env);
  expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toEqual([]);
  await expect(runCli(["projects", "add", "x", projectId, "--local-root", tmpdir()], env)).rejects.toMatchObject({
    code: "POLICY_DENIED",
  });
  await expect(runCli(["projects", "--token", "SECRET"], env)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(JSON.stringify(output.mock.calls)).not.toContain("SECRET");
});

it("detects a sole self-hosted Git profile and uses injected probes for Docker", async () => {
  const { Capabilities } = await import("../src/overleaf/capabilities.js");
  const config = loadConfig({ OVERLEAF_MCP_HOME: home, OVERLEAF_MCP_ALLOWED_ORIGINS: origin + ",https://lab.example" });
  const credentials = new MemoryCredentialStore();
  await credentials.set({ origin: "https://lab.example", profile: "default", mode: "git", token: "SECRET" });
  const probe = vi.fn(async () => true);
  const caps = new Capabilities(config, credentials, { request: vi.fn() }, probe);
  try {
    expect(await caps.status()).toMatchObject({
      origin: "https://lab.example",
      auth: { git: "configured" },
      compile: { docker: true },
    });
    expect(probe).toHaveBeenCalledWith("docker", expect.arrayContaining(["image", "inspect"]), expect.any(AbortSignal));
    expect(probe).toHaveBeenCalledWith("latexmk", ["-norc", "-v"], expect.any(AbortSignal));
  } finally {
    caps.close();
  }
});

it("keeps the inferred origin when binding a discovered ID", async () => {
  const { createCredentialStore } = await import("../src/overleaf/credentials.js");
  const env = { OVERLEAF_MCP_HOME: home };
  const store = createCredentialStore(loadConfig(env), true);
  await store.set({ ...ref, origin: "https://lab.example", cookie: "overleaf.sid=fake" });
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runCli(["projects", "add", "paper", projectId, "--profile", "lab"], env);
  const state = new StateStore(loadConfig(env));
  try {
    expect(state.getBinding("paper")).toMatchObject({ origin: "https://lab.example", projectId });
  } finally {
    state.close();
  }
});

it("closes injected resources once even without a connected client", async () => {
  const close = vi.fn();
  const config = loadConfig({ OVERLEAF_MCP_HOME: home });
  const state = new StateStore(config);
  vi.spyOn(state, "close");
  const server = createMcpOverleafServer({
    config,
    state,
    webTransport: { request: vi.fn(), close },
  });
  await server.close();
  await server.close();
  expect(close).toHaveBeenCalledTimes(1);
  expect(state.close).toHaveBeenCalledTimes(1);
});

describe("manuscript workflow over MCP", () => {
  let web: MockWebTransport;
  let state: StateStore;
  let client: Client;
  let allowed: string;
  let probe: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    web = new MockWebTransport(projectId);
    const credentials = new MemoryCredentialStore();
    await credentials.set({ ...ref, profile: "default", cookie: "overleaf_session2=SECRET" });
    allowed = join(home, "allowed");
    mkdirSync(allowed);
    const config = loadConfig({ OVERLEAF_MCP_HOME: join(home, "private"), OVERLEAF_MCP_ALLOWED_ROOTS: allowed });
    state = new StateStore(config);
    probe = vi.fn(async () => false);
    const server = createMcpOverleafServer({ config, credentials, webTransport: web, state, probeTool: probe });
    client = new Client({ name: "vitest", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
  });
  afterEach(async () => client?.close());

  async function call(name: string, args: Record<string, unknown>, onprogress?: () => void) {
    const result = await client.callTool({
      name: "overleaf_" + name,
      arguments: { ...(name !== "artifact" && { project: projectId }), ...args },
    }, undefined, { onprogress });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    const { structuredContent } = CallToolResultSchema.parse(result);
    expect(structuredContent).toBeDefined();
    return structuredContent!;
  }
  const pull = (action: string, args = {}) => call("pull", { action, ...args });

  it("checks live Web review metadata for protected documents before modifying any files", async () => {
    const { localRoot, alias } = await pull("materialize");
    state.saveBinding({ ...state.getBinding(String(alias))!, reviewPolicy: "protect" });
    writeFileSync(join(String(localRoot), "new.tex"), "chapter");
    writeFileSync(join(String(localRoot), "main.tex"), "replacing a commented passage");
    const { changeSetId, reviewMetadata } = await call("inspect", { view: "diff" });
    expect(reviewMetadata).toMatchObject({ policy: "protect", atRisk: true });
    expect(await call("publish", { changeSetId })).toMatchObject({ error: { code: "REVIEW_METADATA_AT_RISK" } });
    expect(web.otRequests).toEqual([]);
    expect(web.requests.filter(r => r.method === "POST")).toEqual([]);
  });

  it("publishes the exact Web preview once and returns the durable result on replay", async () => {
    const { localRoot, alias } = await pull("materialize");
    const file = join(String(localRoot), "main.tex");
    writeFileSync(file, "edited manuscript");
    const { changeSetId } = await call("inspect", { view: "diff" });
    const publish = () => call("publish", { project: alias, changeSetId });
    const release = state.acquireProjectLock({ origin, projectId });
    try {
      expect(await publish()).toMatchObject({ error: { code: "PROJECT_BUSY" } });
    } finally {
      release();
    }
    writeFileSync(file, "later changes");
    expect(await publish()).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(web.main).toBe("hello");
    writeFileSync(file, "edited manuscript");
    const result = await publish();
    expect(result).toMatchObject({
      transport: "web-ot", changeSetId, status: "verified", publicationId: expect.any(String),
      operations: [{ path: "main.tex", status: "verified", kind: "update_doc" }],
    });
    expect(web.main).toBe("edited manuscript");
    expect(web.otRequests).toEqual(["d1"]);
    const requests = web.requests.length;
    expect(await publish()).toEqual(result);
    expect(web.requests.length).toBe(requests);
    expect(await call("status", {})).toMatchObject({ sync: { localDiverged: false } });
    expect(readFileSync(join(home, "private", "state.sqlite")).includes("edited manuscript")).toBe(false);
  });

  it("rejects expired previews, pull previews, and another project's change set without sending", async () => {
    const { localRoot } = await pull("materialize");
    writeFileSync(join(String(localRoot), "main.tex"), "draft");
    const { changeSetId, expiresAt } = await call("inspect", { view: "diff" });
    const wrong = await pull("preview");
    expect(await call("publish", { changeSetId: wrong.changeSetId })).toMatchObject({ error: { code: "INVALID_ARGS" } });
    expect(await call("publish", { project: "b".repeat(24), changeSetId })).toMatchObject({ error: { code: "INVALID_ARGS" } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Number(expiresAt));
    try {
      expect(await call("publish", { changeSetId })).toMatchObject({ error: { code: "CHANGESET_EXPIRED" } });
    } finally {
      clock.mockRestore();
    }
    expect(state.getChangeSet(String(changeSetId))?.consumedAt).toBeUndefined();
    expect(web.main).toBe("hello");
  });

  it("blocks publication after interruption until a fresh pull reconciles the remote state", async () => {
    const { localRoot } = await pull("materialize");
    writeFileSync(join(String(localRoot), "main.tex"), "new manuscript");
    const { changeSetId } = await call("inspect", { view: "diff" });
    const oldPull = await pull("preview");
    const { publicationId } = state.createPublication(String(changeSetId), [{ path: "main.tex", kind: "update_doc" }]);
    state.updatePublicationOp(publicationId, 0, "in_flight");
    expect(await call("publish", { changeSetId })).toMatchObject({
      error: { code: "OUTCOME_UNKNOWN", retryable: false, details: { publicationId, operations: [{ status: "in_flight" }] } },
    });
    const pending = await call("inspect", { view: "diff" });
    expect(await call("publish", { changeSetId: pending.changeSetId })).toMatchObject({
      error: { code: "OUTCOME_UNKNOWN", retryable: false },
    });
    expect(await pull("apply", { changeSetId: oldPull.changeSetId })).toMatchObject({ error: { code: "STALE_BASE" } });
    const recovery = await pull("preview");
    expect(await pull("apply", { changeSetId: recovery.changeSetId })).toMatchObject({ conflicts: [] });
    expect(state.getPublication(publicationId)?.status).toBe("in_flight");
    expect(state.listUnfinishedPublications(origin + "/project/" + projectId)).toEqual([]);
    const next = await call("inspect", { view: "diff" });
    expect(await call("publish", { changeSetId: next.changeSetId })).toMatchObject({ status: "verified" });
    expect(web.otRequests).toEqual(["d1"]);
  });

  it("cannot clear an uncertain Web write by switching transport or excluding its path", async () => {
    const { localRoot, alias } = await pull("materialize");
    writeFileSync(join(String(localRoot), "second.tex"), "work in progress");
    const diff = await call("inspect", { view: "diff" });
    const { publicationId } = state.createPublication(String(diff.changeSetId), [{ kind: "update_doc", path: "second.tex" }]);
    state.updatePublicationOp(publicationId, 0, "in_flight");
    state.updatePublicationOp(publicationId, 0, "unknown", "OUTCOME_UNKNOWN");
    expect(await pull("preview", { syncBackend: "git" })).toMatchObject({
      error: { code: "OUTCOME_UNKNOWN", retryable: false },
    });
    const binding = state.getBinding(String(alias))!;
    state.saveBinding({ ...binding, exclude: ["second.tex"] });
    expect(await pull("materialize")).toMatchObject({ error: { code: "POLICY_DENIED" } });
    expect(state.recoveryOperations(origin + "/project/" + projectId)).toMatchObject([{ publicationId }]);
    state.saveBinding(binding);
    web.second = "work in progress";
    const recovery = await pull("preview");
    expect(await pull("apply", { changeSetId: recovery.changeSetId })).toMatchObject({ reconciled: [publicationId] });
    expect(state.getBaseline(origin + "/project/" + projectId, "second.tex")?.docVersion).toBe(12);
  });

  it("requires reconciliation after concurrent edits, including after a pull with outstanding conflicts", async () => {
    const { localRoot } = await pull("materialize");
    const main = join(String(localRoot), "main.tex");
    writeFileSync(main, "hello edited");
    web.concurrentPrefix = "collaborator\n";
    const diff = await call("inspect", { view: "diff" });
    expect(await call("publish", { changeSetId: diff.changeSetId })).toMatchObject({
      status: "verified_with_concurrent_changes", requiresPull: true,
    });
    const conflict = await pull("preview");
    expect(await pull("apply", { changeSetId: conflict.changeSetId })).toMatchObject({
      conflicts: [{ path: "main.tex" }], reconciled: [],
    });
    expect(await call("status", {})).toMatchObject({ sync: { requiresPull: true } });
    const fresh = await call("inspect", { view: "diff" });
    expect(await call("publish", { changeSetId: fresh.changeSetId })).toMatchObject({ error: { code: "SYNC_CONFLICT" } });
    writeFileSync(main, "collaborator\nhello edited");
    const resolved = await pull("preview");
    expect(await pull("apply", { changeSetId: resolved.changeSetId })).toMatchObject({ reconciled: [expect.any(String)] });
    expect(state.recoveryOperations(origin + "/project/" + projectId)).toHaveLength(0);
    expect(web.otRequests).toEqual(["d1"]);
  });

  it("binds by canonical ID, reads local source and returns read-only comment data", async () => {
    const result = await pull("materialize");
    expect(result).toMatchObject({ localRoot: expect.any(String), snapshotId: expect.any(String), conflicts: [] });
    const [binding] = state.listBindings();
    const root = join(home, "private", "workspaces", binding.workspaceId, "source");
    expect(realpathSync(result.localRoot as string)).toBe(realpathSync(root));
    expect(readFileSync(join(root, "main.tex"), "utf8")).toBe(web.main);
    expect(await call("inspect", { view: "tree", project: binding.alias })).toMatchObject({
      entries: expect.arrayContaining([expect.objectContaining({ path: "figures/image.pdf", kind: "file" })]),
    });
    expect(await call("inspect", { view: "comments", status: "all" })).toMatchObject({
      coverage: "complete", untrusted: true, threads: expect.any(Array),
    });
    writeFileSync(join(root, "main.tex"), "first\nsecond\nthird");
    expect(await call("inspect", { view: "source", path: "main.tex", startLine: 2, endLine: 2 })).toMatchObject({
      text: "second", untrusted: true, backend: "local",
    });
    expect(await call("inspect", { view: "source", path: "../state.sqlite" })).toMatchObject({
      error: { code: "INVALID_PATH" },
    });
    const diff = await call("inspect", { view: "diff", direction: "publish" });
    expect(diff).toMatchObject({
      changeSetId: expect.any(String), conflicts: [], reviewMetadata: { coverage: "complete" },
      changes: [expect.objectContaining({ path: "main.tex", status: "outgoing" })],
    });
    const plan = state.getChangeSet(diff.changeSetId as string)!;
    expect(plan).toMatchObject({ direction: "publish", transport: "web-ot" });
    expect(plan.planJson).not.toContain("third");
    expect(await pull("apply", { changeSetId: plan.changeSetId })).toMatchObject({ error: { code: "INVALID_ARGS" } });
    expect(state.getChangeSet(plan.changeSetId)?.consumedAt).toBeUndefined();
  });

  it("locks aliases and IDs together, rejects stale previews and advances only verified paths", async () => {
    const { localRoot } = await pull("materialize");
    const [binding] = state.listBindings();
    const unlock = state.acquireProjectLock(binding);
    try {
      expect(await pull("preview", { project: projectId.toUpperCase() })).toMatchObject({ error: { code: "PROJECT_BUSY" } });
    } finally {
      unlock();
    }
    const main = join(localRoot as string, "main.tex");
    const second = join(localRoot as string, "second.tex");
    web.main = "remote";
    const preview = await pull("preview");
    expect(readFileSync(main, "utf8")).toBe("hello");
    writeFileSync(main, "unpublished local text");
    expect(await pull("apply", { changeSetId: preview.changeSetId })).toMatchObject({ error: { code: "STALE_BASE" } });
    const old = await pull("preview");
    web.second = "new incoming";
    expect(await pull("apply", { changeSetId: old.changeSetId })).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(readFileSync(second, "utf8")).toBe("world");
    const diff = await call("inspect", { view: "diff", direction: "pull" });
    expect(diff).toMatchObject({ conflicts: [{ path: "main.tex", status: "conflict" }] });
    const apply = () => pull("apply", { changeSetId: diff.changeSetId, project: binding.alias });
    expect(await apply()).toMatchObject({ applied: ["second.tex"], conflicts: [{ path: "main.tex" }] });
    expect(await apply()).toMatchObject({ error: { code: "CHANGESET_CONSUMED" } });
    expect(readFileSync(main, "utf8")).toBe("unpublished local text");
    expect(readFileSync(second, "utf8")).toBe("new incoming");
    expect(await pull("preview")).toMatchObject({ changes: [{ path: "main.tex", status: "conflict" }] });
  });

  it("prevents first association overwrites and denies targets outside the allowlist or inside .git", async () => {
    for (const targetDir of [home, join(allowed, ".git", "objects")]) {
      expect(await pull("materialize", { targetDir })).toMatchObject({ error: { code: "POLICY_DENIED" } });
    }
    writeFileSync(join(allowed, "main.tex"), "keep this");
    expect(await pull("materialize", { targetDir: allowed })).toMatchObject({
      error: { code: "SYNC_CONFLICT", details: { conflicts: expect.arrayContaining([
        expect.objectContaining({ path: "main.tex", status: "first_association_conflict" }),
      ]) } },
    });
    expect(readFileSync(join(allowed, "main.tex"), "utf8")).toBe("keep this");
    expect(existsSync(join(allowed, "second.tex"))).toBe(false);
    expect(state.listBindings()).toEqual([]);
  });

  it("ties previews to their target directory and persists external bindings", async () => {
    const targetDir = join(allowed, "project");
    const { changeSetId } = await pull("preview", { targetDir });
    expect(existsSync(targetDir)).toBe(false);
    expect(await pull("apply", { changeSetId, targetDir: allowed })).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(await pull("apply", { changeSetId, targetDir })).toMatchObject({ applied: expect.arrayContaining(["main.tex"]) });
    expect(state.listBindings()[0].localRoot).toBe(realpathSync(targetDir));
  });

  it("reads a Web snapshot before materialization and refuses a conflicting live root", async () => {
    const file = { view: "source", path: "main.tex" };
    expect(await call("inspect", file)).toMatchObject({ text: "hello", backend: "web", untrusted: true });
    expect(await call("inspect", { view: "tree", path: "figures/" })).toMatchObject({
      entries: [{ path: "figures/image.pdf", fileId: "f1" }],
    });
    web.liveMain = "newer live document";
    expect(await pull("materialize")).toMatchObject({ error: { code: "STALE_BASE" } });
    expect(state.listBindings()).toEqual([]);
  });

  it("allows remote-only edits, refreshes divergence and never reuses another build's PDF", async () => {
    await pull("materialize");
    web.main = "updated by co-author";
    expect(await call("status", { refresh: true })).toMatchObject({
      sync: { incoming: 1, outgoing: 0, conflicts: 0, localDiverged: false },
    });
    const first = await call("build", { pageLimit: 2 });
    expect(first).toMatchObject({ status: "success", localDiverged: false, pageLimitExceeded: true });
    expect(await call("artifact", { kind: "pdf", buildId: first.buildId })).toMatchObject({ stale: true });
    web.compileStatus = "error";
    web.outputs = ["figure.pdf", "output.log"];
    web.log = "! Undefined control sequence.\nl.2 \\oops";
    const next = await call("build", {});
    expect(next).toMatchObject({ status: "error", diagnostics: [{ code: "LATEX_ERROR", line: 2 }] });
    expect(await call("artifact", { kind: "pdf", buildId: next.buildId })).toMatchObject({
      error: { code: "CAPABILITY_UNAVAILABLE" },
    });
    expect(await call("artifact", { kind: "log", buildId: next.buildId })).toMatchObject({ log: web.log });
  });

  it("reserves an external directory across unrelated project locks, including nested roots", async () => {
    const external = realpathSync(allowed);
    state.saveBinding({
      alias: "one", origin, projectId, workspaceId: "one", localRoot: external, profile: "default",
      syncBackend: "web", reviewPolicy: "warn", roots: [], include: [], exclude: [],
    });
    const second = new StateStore(loadConfig({ OVERLEAF_MCP_HOME: join(home, "private") }));
    const release = state.acquireProjectLock({ origin, projectId });
    try {
      for (const localRoot of [external, join(external, "subdirectory")]) {
        expect(() => second.saveBinding({
          ...state.getBinding("one")!, alias: "two", projectId: "e".repeat(24), workspaceId: "two", localRoot,
        })).toThrow(expect.objectContaining({ code: "WORKSPACE_BUSY" }));
      }
      expect(() => second.removeBinding("one")).toThrow(expect.objectContaining({ code: "PROJECT_BUSY" }));
    } finally {
      release();
      second.close();
    }
  });

  it("uses the preview destination when applying to an unmaterialized alias", async () => {
    state.saveBinding({
      alias: "draft", origin, projectId, workspaceId: "draft", profile: "default",
      syncBackend: "web", reviewPolicy: "warn", roots: [], include: [], exclude: [],
    });
    const targetDir = join(allowed, "draft");
    const preview = await pull("preview", { project: "draft", targetDir });
    expect(preview).toMatchObject({ changeSetId: expect.any(String) });
    expect(state.getBinding("draft")?.localRoot).toBeUndefined();
    expect(await pull("apply", { project: "draft", changeSetId: preview.changeSetId })).toMatchObject({
      applied: expect.arrayContaining(["main.tex"]),
    });
    expect(state.getBinding("draft")?.localRoot).toBe(realpathSync(targetDir));
  });

  it("keeps artifacts but flags a coauthor edit during compilation even if local files still match", async () => {
    await pull("materialize");
    const request = web.request.bind(web);
    vi.spyOn(web, "request").mockImplementation(async req => {
      if (req.path.endsWith("/compile")) web.second = "concurrent edit";
      return request(req);
    });
    const build = await call("build", {});
    expect(build).toMatchObject({ status: "success", sourceVerification: "changed" });
    expect(await call("artifact", { kind: "pdf", buildId: build.buildId })).toMatchObject({
      stale: true, sourceVerification: "changed", pdfPath: expect.any(String),
    });
    expect(await call("status", {})).toMatchObject({ latestBuild: { stale: true } });
  });

  it("checks the remote on refresh when an unbound project has a build", async () => {
    const build = await call("build", {});
    expect(build).toMatchObject({ sourceVerification: "matched" });
    expect(await call("artifact", { kind: "summary", buildId: build.buildId })).toMatchObject({
      stalenessBasis: "build_only",
    });
    web.second = "new remote chapter";
    expect(await call("status", { refresh: true })).toMatchObject({
      latestBuild: { stale: true, stalenessBasis: "web" },
    });
  });

  it("uses the building workspace when two aliases share the same Overleaf URL", async () => {
    const { alias } = await pull("materialize");
    const { buildId } = await call("build", { project: alias });
    state.saveBinding({ ...state.listBindings()[0], alias: "different", workspaceId: "different" });
    expect(await call("artifact", { kind: "summary", buildId })).toMatchObject({ stale: false });
    state.removeBinding("different");
    expect(await call("status", { project: alias })).toMatchObject({ sync: { associated: true, localDiverged: false } });
  });

  it("returns only the located page as a PNG content block", async () => {
    probe.mockImplementation(async (name: string) => name === "pdftoppm");
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    vi.spyOn(processRunner, "runProcess").mockImplementation(async (name, args) => {
      expect(name).toBe("pdftoppm");
      expect(args.slice(0, 4)).toEqual(["-f", "2", "-l", "2"]);
      writeFileSync(args.at(-1) + ".png", png);
      return { code: 0, stdout: "", stderr: "" };
    });
    const { buildId } = await call("build", { root: "second.tex" });
    const response = await client.callTool({
      name: "overleaf_artifact",
      arguments: { buildId, kind: "pages", locate: { file: "main.tex", line: 2 }, pages: [1, 3] },
    });
    expect(response.structuredContent).toMatchObject({ pages: [2], pageSource: "remote" });
    expect(response.content).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "image", data: png.toString("base64"), mimeType: "image/png" },
    ]);
  });

  it("compiles the Web snapshot, reports progress, locates pages, then discloses divergence and staleness", async () => {
    const { localRoot } = await pull("materialize");
    const progress = vi.fn();
    const build = await call("build", { target: "remote" }, progress);
    expect(progress).toHaveBeenCalled();
    expect(build).toMatchObject({ buildId: expect.any(String), localDiverged: false, status: "success" });
    const artifact = (kind: string, args = {}) => call("artifact", { kind, buildId: build.buildId, ...args });
    expect(await artifact("summary")).toMatchObject({ stale: false });
    expect(await artifact("log", { logLimit: 3 })).toMatchObject({ log: expect.stringMatching(/^.{1,3}$/s) });
    expect(await artifact("pdf")).toMatchObject({ pdfPath: expect.stringMatching(/output\.pdf$/) });
    expect(await artifact("pages", { locate: { file: "main.tex", line: 2 } })).toMatchObject({
      pages: [expect.any(Number)], renderFallback: "pdf_path",
    });
    expect(web.requests.some(r => r.path.includes("/sync/code?"))).toBe(true);
    writeFileSync(join(localRoot as string, "main.tex"), "unpublished manuscript");
    expect(await artifact("summary")).toMatchObject({ stale: true });
    expect(await call("status", {})).toMatchObject({
      source: { local: true }, workspace: { localRoot, workspaceId: expect.any(String) },
      sync: { localDiverged: true }, latestBuild: { buildId: build.buildId, stale: true },
    });
    const compileCalls = () => web.requests.filter(r => r.path.endsWith("/compile")).length;
    expect(await call("build", { target: "remote" })).toMatchObject({ error: { code: "LOCAL_DIVERGED" } });
    expect(compileCalls()).toBe(1);
    const override = await call("build", { allowDivergedRemote: true });
    expect(override).toMatchObject({ localDiverged: true, snapshotId: build.snapshotId });
    expect(compileCalls()).toBe(2);
    expect(await call("artifact", { buildId: override.buildId, kind: "summary" })).toMatchObject({ stale: true });
    expect(readFileSync(join(home, "private", "state.sqlite")).includes("unpublished manuscript")).toBe(false);
  });
});
