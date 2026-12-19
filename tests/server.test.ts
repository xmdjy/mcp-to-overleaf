import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { MemoryCredentialStore } from "../src/overleaf/credentials.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import type { WebRequest, WebTransport } from "../src/backends/web/transport.js";
import { createMcpOverleafServer } from "../src/server.js";
import { runCli } from "../src/cli/index.js";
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

  it("exposes both read-only tool annotations and all inspect views before probing", async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(["overleaf_inspect", "overleaf_status"]);
    for (const tool of tools)
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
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
      ["diff", "CAPABILITY_UNAVAILABLE"],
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
  const state = { close: vi.fn(), listBindings: () => [] };
  const server = createMcpOverleafServer({
    config: loadConfig({ OVERLEAF_MCP_HOME: home }),
    state,
    webTransport: { request: vi.fn(), close },
  });
  await server.close();
  await server.close();
  expect(close).toHaveBeenCalledTimes(1);
  expect(state.close).toHaveBeenCalledTimes(1);
});
