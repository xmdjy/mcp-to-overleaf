import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSetup } from "../src/cli/setup.js";
import { runAuth } from "../src/cli/auth.js";
import { runCli } from "../src/cli/index.js";
import type { WebTransport } from "../src/backends/web/transport.js";
import { loadConfig } from "../src/config.js";
import { MemoryCredentialStore } from "../src/overleaf/credentials.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { createMcpOverleafServer } from "../src/server.js";
import { readClipboard } from "../src/utils/clipboard.js";
import type { runProcess } from "../src/utils/process-runner.js";

const directories: string[] = [];
const clients: Client[] = [];
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "overleaf-setup-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("setup CLI", () => {
  function setupOptions() {
    const home = temporaryDirectory();
    return { env: { HOME: home, USERPROFILE: home }, write: vi.fn() };
  }

  it.each([
    [[], ".gemini/config/mcp_config.json", "overleaf"],
    [["--client", "cursor", "--name", "overleaf-local"], ".cursor/mcp.json", "overleaf-local"],
  ] as const)("creates missing client directories and registers absolute paths for %s", async (args, path, name) => {
    const options = setupOptions();
    await runSetup([...args, "--json"], options);
    const configPath = join(options.env.HOME, path);
    const entry = {
      command: realpathSync.native(process.execPath),
      args: [resolve(import.meta.dirname, "../dist/index.js")],
    };
    expect(JSON.parse(options.write.mock.calls[0][0])).toMatchObject({ configPath, name, entry, dryRun: false });
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ mcpServers: { [name]: entry } });
  });

  it("preserves unrelated settings, sibling servers and server options without printing existing secrets", async () => {
    const options = setupOptions();
    const path = join(options.env.HOME, "custom config.json");
    const original = {
      preferences: { theme: "light" },
      mcpServers: {
        other: { command: "other", env: { KEY: "sibling-secret" } },
        overleaf: { command: "old", args: ["old"], env: { KEY: "existing-secret" } },
      },
    };
    writeFileSync(path, JSON.stringify(original));
    for (const extra of [["--json", "--dry-run"], [], ["--json"]]) {
      await runSetup(["--config-path", path, ...extra], options);
      const config = JSON.parse(readFileSync(path, "utf8"));
      if (extra.includes("--dry-run")) expect(config).toEqual(original);
      else expect(config).toEqual({
        ...original,
        mcpServers: {
          ...original.mcpServers,
          overleaf: {
            ...original.mcpServers.overleaf,
            command: realpathSync.native(process.execPath),
            args: [resolve(import.meta.dirname, "../dist/index.js")],
          },
        },
      });
    }
    expect(JSON.stringify(options.write.mock.calls)).not.toContain("secret");
  });

  it("previews the path and command without creating files or directories", async () => {
    const options = setupOptions();
    await runSetup(["--dry-run"], options);
    const output = options.write.mock.calls.flat().join("\n");
    expect(output).toContain(join(options.env.HOME, ".gemini", "config", "mcp_config.json"));
    expect(output).toContain(JSON.stringify(resolve(import.meta.dirname, "../dist/index.js")));
    expect(existsSync(join(options.env.HOME, ".gemini"))).toBe(false);
  });

  it.each(['{"secret": BROKEN}', "", "null", "[]", "123", '{"mcpServers":[]}', '{"mcpServers":{"overleaf":null}}'])(
    "leaves malformed or non-object config untouched (%s)",
    async contents => {
      const options = setupOptions();
      const path = join(options.env.HOME, "client.json");
      writeFileSync(path, contents);
      await expect(runSetup(["--config-path", path], options)).rejects.toMatchObject({
        code: "INVALID_ARGS",
        message: expect.not.stringContaining("secret"),
      });
      expect(readFileSync(path, "utf8")).toBe(contents);
      expect(options.write).not.toHaveBeenCalled();
    },
  );

  it.each(["", " ", "../server", "__proto__", "constructor", "unsafe\nname"])("rejects unsafe name %j", async name => {
    const options = setupOptions();
    await expect(runSetup(["--name", name], options)).rejects.toMatchObject({ code: "INVALID_ARGS" });
    expect(existsSync(join(options.env.HOME, ".gemini"))).toBe(false);
  });

  it("prefers a stable fnm default when the temporary Node path disappears and warns if neither works", async () => {
    const options = setupOptions();
    const home = options.env.HOME;
    const execPath = join(home, "fnm_multishells", "expired", "node");
    const env = { ...options.env, FNM_DIR: join(home, "fnm") };
    const preview = async () => {
      await runSetup(["--dry-run", "--json"], { ...options, env, execPath });
      return JSON.parse(options.write.mock.calls.at(-1)![0]);
    };
    expect((await preview()).warning).toMatch(/stable Node/);
    const bin = join(env.FNM_DIR, "aliases", "default", process.platform === "win32" ? "" : "bin");
    mkdirSync(bin, { recursive: true });
    const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
    writeFileSync(node, "", { mode: 0o700 });
    const result = await preview();
    expect(result.entry.command).toBe(realpathSync.native(node));
    expect(result.warning).toBeUndefined();
  });
});

it("routes setup and documents both CLI entry points", async () => {
  const home = temporaryDirectory();
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  await runCli(["setup", "--client", "cursor", "--dry-run", "--json"], { HOME: home, USERPROFILE: home });
  expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({ configPath: join(home, ".cursor", "mcp.json") });
  await runCli(["--help"]);
  expect(write.mock.calls[1][0]).toContain("setup");
  expect(write.mock.calls[1][0]).toContain("--clipboard");
});

const secret = "private-session-value";
const origin = "https://ce.example.edu";
const projectId = "abcdef0123456789abcdef01";
const url = origin + "/project/" + projectId;
const curl = "curl '" + origin + "/project' -A 'private-agent' -b 'overleaf.sid=" + secret + "; GCLB=private-route'";
const leaked = /private-session-value|private-route|private-csrf|private-agent|private-query|private-paste/;
const dashboard = (email = "researcher@example.edu") => ({
  status: 200, headers: new Headers(),
  body: Buffer.from('<meta name="ol-csrfToken" content="private-csrf"><meta name="ol-userEmail" content="' + email + '">'),
});

async function harness(env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ OVERLEAF_MCP_HOME: temporaryDirectory(), ...env });
  const state = new StateStore(config);
  const credentials = new MemoryCredentialStore();
  const request = vi.fn<WebTransport["request"]>(async req => {
    if (req.headers?.Cookie?.includes("expired")) throw new OverleafMcpError("AUTH_EXPIRED", secret);
    if (req.path === "/project") return dashboard();
    return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify({ projects: [{ id: projectId, name: "Proof" }] })) };
  });
  const clipboard = vi.fn(async () => secret);
  const server = createMcpOverleafServer({
    config, state, credentials, webTransport: { request }, readClipboard: clipboard, probeTool: async () => false,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "onboarding-test", version: "1" });
  clients.push(client);
  await server.connect(a);
  await client.connect(b);
  async function call(args: Record<string, unknown>, name = "connect") {
    const result = await client.callTool({ name: "overleaf_" + name, arguments: args });
    expect(JSON.stringify(result)).not.toMatch(leaked);
    return result;
  }
  return { config, state, credentials, request, clipboard, call, client };
}

describe("overleaf_connect", () => {
  it("advertises a strict schema, safe annotations and strict chat policy", async () => {
    const { config, client } = await harness();
    expect(config.allowChatAuth).toBe(true);
    for (const value of ["", "1", "TRUE", "false "]) {
      expect(() => loadConfig({ OVERLEAF_MCP_HOME: config.homeDir, OVERLEAF_MCP_ALLOW_CHAT_AUTH: value }))
        .toThrow(expect.objectContaining({ code: "INVALID_ARGS" }));
    }
    const tool = (await client.listTools()).tools.find(t => t.name === "overleaf_connect")!;
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.inputSchema.properties?.mode).toMatchObject({ default: "web", enum: ["web", "git"] });
    expect(Object.keys(tool.inputSchema.properties!).sort()).toEqual([
      "alias", "baseUrl", "compileTarget", "cookieName", "credential", "fromClipboard",
      "localRoot", "mode", "profile", "project", "reviewPolicy",
    ]);
  });

  it.each([
    [secret, "overleaf_session2=" + secret],
    ["Cookie: overleaf_session2=" + secret + "; GCLB=private-route", "overleaf_session2=" + secret + "; GCLB=private-route"],
  ])("verifies the Web paste before saving and refreshes status in the same client (%#)", async (credential, cookie) => {
    const { call, credentials, request, config } = await harness();
    expect((await call({}, "status")).structuredContent).toMatchObject({ auth: { web: "unconfigured" } });
    const set = vi.spyOn(credentials, "set");
    const result = await call({ credential, fromClipboard: false });
    expect(result.structuredContent).toEqual({
      connected: true, mode: "web", origin: config.baseUrl, profile: "default", storageBackend: "memory",
      accountEmail: "researcher@example.edu", nextAction: expect.any(String),
    });
    expect(request.mock.calls[0][0]).toMatchObject({ path: "/project", headers: { Cookie: cookie } });
    expect(request.mock.invocationCallOrder[0]).toBeLessThan(set.mock.invocationCallOrder[0]);
    expect((await call({}, "status")).structuredContent).toMatchObject({ auth: { web: "verified" } });
  });

  it("infers cURL origin even with only a bare project ID, and retries without changing the workspace", async () => {
    const { call, credentials, state, request } = await harness();
    const args = { credential: curl, project: projectId.toUpperCase(), alias: "paper" };
    const result = await call(args);
    expect(result.structuredContent).toMatchObject({
      origin, binding: { origin, projectId, alias: "paper", reviewPolicy: "warn", syncBackend: "web" },
    });
    expect(request.mock.calls[0][0].origin).toBe(origin);
    expect(await credentials.get({ origin, profile: "default", mode: "web" })).toMatchObject({
      cookie: "overleaf.sid=" + secret + "; GCLB=private-route", userAgent: "private-agent",
    });
    const binding = state.getBinding("paper");
    expect((await call(args)).structuredContent).toEqual(result.structuredContent);
    expect(state.listBindings()).toEqual([binding]);
    expect((await call({ project: "paper" }, "status")).structuredContent).toMatchObject({
      origin, auth: { web: "verified" }, project: { visible: true, projectId },
    });
    expect((await call({}, "status")).structuredContent).toMatchObject({ origin, auth: { web: "verified" } });
  });

  it("infers the CE host from the project URL and persists local policy and profile", async () => {
    const allowed = temporaryDirectory();
    const { call, state, credentials, request } = await harness({ OVERLEAF_MCP_ALLOWED_ROOTS: allowed });
    const args = {
      credential: secret, cookieName: "ce.sid", project: url + "?key=private-query", alias: "thesis", profile: "lab",
      localRoot: join(allowed, "paper"), compileTarget: "tectonic", reviewPolicy: "protect",
    };
    const result = await call(args);
    const binding = {
      origin, projectId, alias: "thesis", profile: "lab", syncBackend: "web", reviewPolicy: "protect",
      localRoot: join(realpathSync.native(allowed), "paper"), compileTarget: "tectonic",
    };
    expect(result.structuredContent).toMatchObject({ origin, binding });
    expect(state.getBinding("thesis")).toMatchObject(binding);
    expect(await credentials.get({ origin, mode: "web", profile: "lab" })).toMatchObject({ cookie: "ce.sid=" + secret });
    expect((await call({ project: "thesis" }, "status")).structuredContent).toMatchObject({
      profile: "lab", origin, auth: { web: "verified" },
    });
    request.mockClear();
    expect((await call({ ...args, reviewPolicy: "warn" })).structuredContent).toMatchObject({ error: { code: "INVALID_ARGS" } });
    expect(request).not.toHaveBeenCalled();
    expect(state.getBinding("thesis")).toMatchObject(binding);
  });

  it("uses the project URL as an origin hint without binding or widening an explicit allowlist", async () => {
    const { call, config, request, state } = await harness({ OVERLEAF_MCP_ALLOWED_ORIGINS: origin });
    expect((await call({ project: url, credential: secret })).structuredContent).toEqual({
      mode: "web", profile: "default", origin, connected: true, storageBackend: "memory",
      accountEmail: "researcher@example.edu", nextAction: expect.any(String),
    });
    expect(request.mock.calls[0][0].origin).toBe(origin);
    expect(state.listBindings()).toEqual([]);
    expect((await call({ credential: secret, mode: "git" })).structuredContent)
      .toMatchObject({ error: { code: "POLICY_DENIED" } });
    expect(config.allowedOrigins).toEqual([origin]);
  });

  it("stores a Git token without Web verification and binds Git as the sync backend", async () => {
    const { call, credentials, request } = await harness();
    const result = await call({ credential: secret, mode: "git", project: url, alias: "git-paper" });
    expect(result.structuredContent).toMatchObject({
      mode: "git", connected: true, origin, binding: { syncBackend: "git", projectId },
    });
    expect(await credentials.get({ origin, profile: "default", mode: "git" })).toMatchObject({ token: secret });
    expect((await call({ project: "git-paper" }, "status")).structuredContent).toMatchObject({ auth: { git: "configured" } });
    expect(request).not.toHaveBeenCalled();
  });

  it("does not claim an alias bound to another project while verification was in flight", async () => {
    const { call, state, request } = await harness();
    request.mockImplementationOnce(async () => {
      state.saveBinding({
        origin, projectId: "f".repeat(24), alias: "paper", profile: "default", workspaceId: "other",
        syncBackend: "web", reviewPolicy: "protect", roots: [], include: [], exclude: [],
      });
      return dashboard();
    });
    const result = await call({ credential: secret, project: url, alias: "paper" });
    expect(result.isError).toBe(true);
    expect(state.getBinding("paper")?.workspaceId).toBe("other");
  });

  it("rejects credentials accidentally duplicated into public profile or alias fields", async () => {
    const { call, state, credentials } = await harness();
    for (const args of [
      { credential: secret, mode: "git", profile: secret },
      { credential: curl, project: url, alias: secret },
    ]) {
      expect((await call(args)).isError).toBe(true);
    }
    expect(state.listBindings()).toEqual([]);
    expect(await credentials.list()).toEqual([]);
  });

  it("invalidates cached project and profile failures even when the store timestamp is identical", async () => {
    const { call, credentials, config } = await harness();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await credentials.set({ profile: "default", origin: config.baseUrl, mode: "web", cookie: "sid=expired" });
    for (const args of [{}, { project: projectId }]) {
      expect((await call(args, "status")).structuredContent).toMatchObject({ auth: { web: "expired" } });
    }
    expect((await call({ credential: secret })).structuredContent).toMatchObject({ connected: true });
    for (const args of [{}, { project: projectId }]) {
      expect((await call(args, "status")).structuredContent).toMatchObject({ auth: { web: "verified" } });
    }
    now.mockRestore();
  });

  it("blocks direct paste when configured but still permits clipboard login", async () => {
    const { call, clipboard, request } = await harness({ OVERLEAF_MCP_ALLOW_CHAT_AUTH: "false" });
    expect((await call({ credential: secret })).structuredContent).toMatchObject({
      error: { code: "POLICY_DENIED", nextAction: expect.stringMatching(/fromClipboard: true.*auth/) },
    });
    expect(clipboard).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect((await call({ fromClipboard: true })).structuredContent).toMatchObject({ connected: true });
    expect(clipboard).toHaveBeenCalledTimes(1);
  });

  it("requires exactly one source and validates dependent options before storing or connecting", async () => {
    const { call, credentials, state, clipboard, request } = await harness();
    for (const args of [
      {}, { fromClipboard: false }, { credential: secret, fromClipboard: true }, { credential: secret, alias: "paper" },
      { credential: secret, localRoot: "dir" }, { credential: secret, project: projectId, reviewPolicy: "warn" },
      { credential: secret, project: url, compileTarget: "latexmk" }, { credential: secret, project: "alias" },
      { credential: secret, project: projectId, alias: "../path" }, { mode: "git", credential: secret, cookieName: "sid" },
      { mode: "git", credential: secret + " invalid" }, { credential: "Cookie: broken " + secret },
    ]) {
      expect(await call(args)).toMatchObject({ isError: true, structuredContent: { error: { code: "INVALID_ARGS" } } });
    }
    for (const args of [
      { mode: secret }, { reviewPolicy: secret }, { compileTarget: secret }, { [secret]: true }, { profile: "" },
    ]) {
      expect((await call({ credential: secret, ...args })).isError).toBe(true);
    }
    expect(clipboard).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(state.listBindings()).toEqual([]);
    expect(await credentials.list()).toEqual([]);
  });

  it("enforces explicit allowlists, conflicting origins and allowed roots before any request", async () => {
    const { call, credentials, request, config } = await harness({ OVERLEAF_MCP_ALLOWED_ORIGINS: "https://www.overleaf.com" });
    for (const args of [
      { credential: curl }, { credential: secret, baseUrl: origin }, { credential: secret, project: url },
      { credential: curl, baseUrl: config.baseUrl }, { credential: curl, project: config.baseUrl + "/project/" + projectId },
      { credential: secret, project: url, baseUrl: config.baseUrl },
      { credential: secret, project: projectId, alias: "paper", localRoot: temporaryDirectory() },
    ]) {
      expect((await call(args)).structuredContent).toMatchObject({ error: { code: "POLICY_DENIED" } });
    }
    expect(request).not.toHaveBeenCalled();
    expect(await credentials.list()).toEqual([]);
    expect(config.allowedOrigins).toEqual([config.baseUrl]);
  });

  it("never returns raw clipboard, transport or storage diagnostics, or reflected secrets from the dashboard", async () => {
    const { call, credentials, state, clipboard, request } = await harness();
    const failure = new OverleafMcpError("ACCESS_DENIED", secret, {
      nextAction: secret, details: { raw: secret }, suggestedArgs: { credential: secret },
    });
    const args = { fromClipboard: true, project: url, alias: "paper" };
    clipboard.mockRejectedValueOnce(failure);
    expect((await call(args)).isError).toBe(true);
    request.mockRejectedValueOnce(failure);
    expect((await call(args)).structuredContent).toMatchObject({ error: { code: "ACCESS_DENIED" } });
    expect(await credentials.list()).toEqual([]);
    vi.spyOn(credentials, "set").mockRejectedValueOnce(failure);
    expect((await call(args)).isError).toBe(true);
    expect(state.listBindings()).toEqual([]);
    request.mockResolvedValueOnce(dashboard(secret + "@example.edu"));
    expect((await call(args)).structuredContent).toMatchObject({ connected: true });
    expect(JSON.stringify(await credentials.list())).not.toMatch(leaked);
  });
});

describe("clipboard commands", () => {
  const ok = { code: 0, stdout: " " + secret + "\r\n", stderr: "private-paste" };
  const limits = { cwd: tmpdir(), timeoutMs: 5000, maxOutputBytes: 256 * 1024 };

  it("uses absolute macOS and Windows system programs with bounded output in a neutral directory", async () => {
    vi.stubEnv("SystemRoot", "D:\\Windows");
    const run = vi.fn<typeof runProcess>().mockResolvedValue(ok);
    expect(await readClipboard({ platform: "darwin", run })).toBe(secret);
    expect(await readClipboard({ platform: "win32", run })).toBe(secret);
    expect(run.mock.calls[0]).toEqual(["/usr/bin/pbpaste", [], expect.objectContaining(limits)]);
    expect(run.mock.calls[1]).toEqual([
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw"],
      expect.objectContaining(limits),
    ]);
    vi.stubEnv("SystemRoot", "relative");
    await expect(readClipboard({ platform: "win32", run })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["wayland-1", "wl-paste", ["wl-paste"]],
    ["wayland-1", "xclip", ["wl-paste", "xclip"]],
    ["wayland-1", "xsel", ["wl-paste", "xclip", "xsel"]],
    [undefined, "xclip", ["xclip"]],
  ] as const)("tries only the appropriate Linux readers with a minimal environment (%s, %s)", async (display, success, expected) => {
    vi.stubEnv("WAYLAND_DISPLAY", display);
    vi.stubEnv("DISPLAY", ":1");
    vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/123");
    vi.stubEnv("PRIVATE_DATA", secret);
    const cwd = temporaryDirectory();
    const run = vi.fn<typeof runProcess>(async command => {
      if (command === success) return ok;
      if (command === "wl-paste") throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", secret);
      return { ...ok, code: 1 };
    });
    expect(await readClipboard({ platform: "linux", run, cwd })).toBe(secret);
    const flags = new Map([
      ["wl-paste", ["--no-newline"]], ["xclip", ["-o", "-selection", "clipboard"]], ["xsel", ["--clipboard", "--output"]],
    ]);
    expect(run.mock.calls).toEqual(expected.map(command => [command, flags.get(command), {
      ...limits, cwd, env: { DISPLAY: ":1", WAYLAND_DISPLAY: display, XDG_RUNTIME_DIR: "/run/user/123", PATH: process.env.PATH },
    }]));
  });

  it.skipIf(process.platform === "win32")("resolves outside the working directory and passes only desktop variables to a real subprocess", async () => {
    const cwd = temporaryDirectory(), bin = temporaryDirectory();
    writeFileSync(join(cwd, "xclip"), "#!/bin/sh\necho wrong", { mode: 0o700 });
    writeFileSync(join(bin, "xclip"), '#!/bin/sh\necho "$DISPLAY|$XDG_RUNTIME_DIR|$HOME|$PRIVATE_DATA|$PATH"', { mode: 0o700 });
    vi.stubEnv("DISPLAY", ":9");
    vi.stubEnv("WAYLAND_DISPLAY", undefined);
    vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/456");
    vi.stubEnv("PRIVATE_DATA", secret);
    vi.stubEnv("PATH", [".", "", cwd, bin].join(delimiter));
    expect(await readClipboard({ platform: "linux", cwd })).toBe(":9|/run/user/456|||" + realpathSync.native(bin));
  });

  it("distinguishes an empty clipboard from missing programs without exposing command diagnostics", async () => {
    const run = vi.fn<typeof runProcess>().mockResolvedValue({ ...ok, stdout: " \r\n" });
    await expect(readClipboard({ platform: "linux", run })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    expect(run).toHaveBeenCalledTimes(1);
    run.mockRejectedValue(new Error(secret));
    await expect(readClipboard({ platform: "linux", run })).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE", message: expect.not.stringMatching(leaked),
    });
    run.mockResolvedValue({ ...ok, code: 1 });
    await expect(readClipboard({ platform: "darwin", run })).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE", message: expect.not.stringMatching(leaked),
    });
  });

  it.each(["TIMEOUT", "OUTPUT_LIMIT_EXCEEDED"] as const)("stops on %s without reading another selection", async code => {
    const run = vi.fn<typeof runProcess>().mockRejectedValue(new OverleafMcpError(code, secret));
    await expect(readClipboard({ platform: "linux", run })).rejects.toMatchObject({
      code, message: expect.not.stringMatching(leaked),
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("auth --clipboard", () => {
  it("uses the shared paste and storage path without reading stdin or printing credentials", async () => {
    const config = loadConfig({ OVERLEAF_MCP_HOME: temporaryDirectory(), OVERLEAF_MCP_ALLOW_CHAT_AUTH: "false" });
    const store = new MemoryCredentialStore();
    const request = vi.fn<WebTransport["request"]>(async () => dashboard());
    const options = {
      readClipboard: vi.fn(async () => curl), readSecret: vi.fn(), store, transport: { request }, write: vi.fn(),
    };
    await runAuth(["--clipboard"], config, options);
    expect(await store.get({ origin, mode: "web", profile: "default" })).toMatchObject({
      cookie: "overleaf.sid=" + secret + "; GCLB=private-route", userAgent: "private-agent",
    });
    options.readClipboard.mockResolvedValue(secret);
    await runAuth(["--clipboard", "--mode", "git"], config, options);
    expect(await store.get({ origin: config.baseUrl, mode: "git", profile: "default" })).toMatchObject({ token: secret });
    expect(options.readSecret).not.toHaveBeenCalled();
    expect(options.readClipboard).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(options.write.mock.calls)).not.toMatch(leaked);
  });

  it("rejects incompatible options before accessing the clipboard", async () => {
    const config = loadConfig({ OVERLEAF_MCP_HOME: temporaryDirectory() });
    const clipboard = vi.fn(async () => secret);
    for (const args of [["--stdin"], ["status"], ["logout"], ["--mode", "git", "--cookie-name", "sid"]]) {
      await expect(runAuth([...args, "--clipboard"], config, { readClipboard: clipboard }))
        .rejects.toMatchObject({ code: "INVALID_ARGS" });
    }
    expect(clipboard).not.toHaveBeenCalled();
  });
});
