import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAuth } from "../src/cli/auth.js";
import { loadConfig } from "../src/config.js";
import { Capabilities } from "../src/overleaf/capabilities.js";
import { MemoryCredentialStore, NativeCredentialStore, parseWebAuthInput } from "../src/overleaf/credentials.js";
import * as runner from "../src/utils/process-runner.js";

const dirs: string[] = [];
function config() {
  const home = mkdtempSync(join(tmpdir(), "auth-hardening-"));
  dirs.push(home);
  return loadConfig({ OVERLEAF_MCP_HOME: home, OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS: "true" });
}
const ref = { origin: "https://uni.example", profile: "lab", mode: "web" } as const;
const credential = { ...ref, cookie: "overleaf.sid=test" };
const ok = { code: 0, stdout: "", stderr: "" };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("H9 trusted command resolution", () => {
  it("fails closed for an invalid Windows system root and anchors system commands to System32", () => {
    vi.stubEnv("SystemRoot", "relative");
    expect(() => runner.windowsSystemExecutable("powershell")).toThrow();
    vi.stubEnv("SystemRoot", "D:\\System");
    expect(runner.windowsSystemExecutable("taskkill")).toBe("D:\\System\\System32\\taskkill.exe");
  });

  it("never selects a program from an untrusted cwd, even if explicitly listed in PATH", async () => {
    const cwd = config().homeDir;
    const name = basename(process.execPath);
    writeFileSync(join(cwd, name), "#!/bin/sh\necho wrong\n", { mode: 0o700 });
    const unsafe = [".", "", cwd, "relative-bin"].join(delimiter);
    const run = (PATH: string) => runner.runProcess(name, ["-p", "1+2"], { cwd, env: { PATH } });
    await expect(run(unsafe)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(run(unsafe + delimiter + dirname(process.execPath))).resolves.toMatchObject({ stdout: "3\n" });
    await expect(runner.runProcess("./" + name, [], { cwd })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
  });

  it("starts all capability probes in a neutral directory", async () => {
    const run = vi.spyOn(runner, "runProcess").mockResolvedValue(ok);
    const caps = new Capabilities(config(), new MemoryCredentialStore(), { request: vi.fn() });
    try {
      await caps.localStatus();
      expect(run).toHaveBeenCalled();
      for (const [, , options] of run.mock.calls) expect(options?.cwd).toBe(tmpdir());
    } finally {
      caps.close();
    }
  });
});

describe("M8 Windows plaintext credential ACL", () => {
  it("reports a Windows ACL in the CLI instead of a Unix mode", async () => {
    const cfg = config();
    const store = new MemoryCredentialStore();
    vi.spyOn(store, "list").mockResolvedValue([{
      origin: cfg.baseUrl, mode: "git", profile: "default", storageBackend: "file", updatedAt: 0,
    }]);
    const write = vi.fn();
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    await runAuth(["--mode", "git", "--file-store"], cfg, { store, write, readSecret: async () => "test" });
    expect(write.mock.calls[0][0]).toContain("Windows ACL");
    expect(write.mock.calls[0][0]).not.toContain("0600");
  });

  it.each(["ok", "icacls failure", "unconfirmed ACL"])("checks the empty file before writing (%s)", async outcome => {
    const cfg = config();
    vi.stubEnv("SystemRoot", "D:\\Windows");
    const system = "D:\\Windows\\System32\\";
    let temp = "";
    let verified = false;
    const store = new NativeCredentialStore(cfg, {
      platform: "win32", fileOnly: true,
      run: async (command, args, options) => {
        expect(options?.cwd).toBe(cfg.homeDir);
        if (command === system + "whoami.exe") return { ...ok, stdout: '"lab","S-1-5-21-12345"' };
        if (command === system + "icacls.exe") {
          temp = args[0];
          expect(statSync(temp).size).toBe(0);
          if (args[1] === "/setowner") {
            expect(args[2]).toBe("*S-1-5-21-12345");
            return ok;
          }
          expect(args.slice(1)).toEqual(["/inheritance:r", "/grant:r", "*S-1-5-21-12345:F"]);
          return { ...ok, code: outcome === "icacls failure" ? 1 : 0 };
        }
        expect(command).toBe(system + "WindowsPowerShell\\v1.0\\powershell.exe");
        expect(args.at(-1)).toContain("GetAccessRules");
        expect(Buffer.from(String(options?.input), "base64").toString("utf16le")).toBe(temp);
        expect(statSync(temp).size).toBe(0);
        verified = true;
        return { ...ok, stdout: outcome === "ok" ? "PRIVATE" : "" };
      },
    });
    if (outcome === "ok") {
      await store.set(credential);
      expect(verified).toBe(true);
      expect(statSync(join(cfg.homeDir, "credentials.json")).size).toBeGreaterThan(0);
    } else {
      await expect(store.set(credential)).rejects.toMatchObject({ code: "POLICY_DENIED", message: expect.stringContaining("DPAPI") });
      expect(verified).toBe(outcome === "unconfirmed ACL");
      expect(readdirSync(cfg.homeDir).some(name => name.endsWith(".json") || name.includes("credentials.json."))).toBe(false);
    }
    expect(temp).toBeTruthy();
    expect(existsSync(temp)).toBe(false);
  });
});

describe("M9 credential mutations", () => {
  it("waits for another process's transaction, preserving concurrent saves and logout in both files", async () => {
    const cfg = config();
    const store = () => new NativeCredentialStore(cfg, { platform: "linux", fileOnly: true });
    await store().set(credential);
    const holder = spawn(process.execPath, ["-e", [
      "const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);",
      "db.exec('BEGIN IMMEDIATE');",
      "process.stdout.write('locked');",
      "process.stdin.once('data', () => { db.close(); process.exit(0); });",
    ].join("\n"), join(cfg.homeDir, "credentials.lock")]);
    const closed = once(holder, "close");
    try {
      await once(holder.stdout, "data");
      const changes = Promise.all([
        store().delete(ref),
        store().set({ ...credential, profile: "a" }),
        store().set({ ...credential, profile: "b" }),
      ]);
      await delay(80);
      expect(await store().list()).toMatchObject([{ profile: ref.profile }]);
      expect(await store().get(ref)).toEqual(credential);
      holder.stdin.end("release");
      await changes;
      expect((await store().list()).map(p => p.profile).sort()).toEqual(["a", "b"]);
      expect(await store().get(ref)).toBeUndefined();
      for (const profile of ["a", "b"]) expect(await store().get({ ...ref, profile })).toMatchObject({ profile });
      expect(Object.keys(JSON.parse(readFileSync(join(cfg.homeDir, "credentials.json"), "utf8")))).toHaveLength(2);
    } finally {
      holder.stdin.end();
      await closed;
    }
  });

  it("keeps native writes inside the same lock and releases it on error", async () => {
    const cfg = config();
    let running = 0, maximum = 0;
    const run = async (_command: string, args: string[]) => {
      maximum = Math.max(maximum, ++running);
      await delay(25);
      running--;
      return { ...ok, code: args[0] === "clear" ? 1 : 0 };
    };
    const store = () => new NativeCredentialStore(cfg, { platform: "linux", run });
    await store().set(credential);
    const results = await Promise.allSettled([store().delete(ref), store().set({ ...credential, profile: "other" })]);
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled"]);
    expect(maximum).toBe(1);
    expect(await store().list()).toHaveLength(2);
  });
});

describe("M10 Keychain interactive input", () => {
  function keychain() {
    const cfg = config();
    let item = "";
    const run = vi.fn<typeof runner.runProcess>(async (_, args, options) => {
      if (args[0] === "-i") {
        const line = String(options?.input);
        expect(Buffer.byteLength(line)).toBeLessThanOrEqual(3800);
        item = line.trim().split(" ").at(-1)!;
      }
      return { ...ok, stdout: item };
    });
    return { cfg, run, store: new NativeCredentialStore(cfg, { platform: "darwin", run }) };
  }

  it("keeps only session, custom and routing cookies from an oversized cURL paste", async () => {
    const { cfg, store } = keychain();
    const useful = "custom.sid=x; overleaf_session2=y; overleaf.sid=z; sharelatex.sid=a; GCLB=g; cf_clearance=c; csrf_token=t";
    await runAuth(["--cookie-name", "custom.sid", "--profile", "lab"], cfg, {
      store, write: vi.fn(),
      readSecret: async () => "curl https://uni.example -b 'tracking=" + "x".repeat(5000) + "; " + useful + "'",
      transport: { request: async () => ({
        status: 200, headers: new Headers(),
        body: Buffer.from('<meta name="ol-csrfToken" content="csrf"><meta name="ol-user" content=\'{"email":"lab@example.org","_id":"123"}\'>'),
      }) },
    });
    expect((await store.get(ref))?.cookie).toBe(useful);
  });

  it("counts command overhead and leaves existing items and profile data unchanged on overflow", async () => {
    const { cfg, store, run } = keychain();
    const original = { ...credential, cookie: credential.cookie + "; tracking=keep" };
    await store.set(original);
    const index = readFileSync(join(cfg.homeDir, "profiles.json"), "utf8");
    run.mockClear();
    const next = { ...credential, cookie: "overleaf.sid=" + "x".repeat(2700) };
    expect(Buffer.from(JSON.stringify(next)).toString("base64").length).toBeLessThan(3800);
    for (const value of [next, { ...ref, mode: "git" as const, token: "x".repeat(4096) }]) {
      await expect(store.set(value)).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED", nextAction: expect.any(String) });
    }
    expect(run).not.toHaveBeenCalled();
    expect(await store.get(ref)).toEqual(original);
    expect(readFileSync(join(cfg.homeDir, "profiles.json"), "utf8")).toBe(index);
    expect(existsSync(join(cfg.homeDir, "credentials.json"))).toBe(false);
  });
});

describe("M11 browser cURL escapes", () => {
  it("recognizes Windows continuations after a normally quoted URL", () => {
    const raw = 'curl "https://uni.example" ^\r\n -b ^"overleaf.sid=a^!^"';
    expect(parseWebAuthInput(raw)).toEqual({ origin: ref.origin, cookie: "overleaf.sid=a!" });
    expect(parseWebAuthInput(raw.replace("^\r\n", ""))).toEqual({ origin: ref.origin, cookie: "overleaf.sid=a!" });
  });
  it("decodes only supported ANSI-C forms and preserves ordinary single-quoted data", () => {
    expect(parseWebAuthInput(String.raw`curl -b $'overleaf.sid=abc\u0021\x2B\U0000003D\\\'\"'`).cookie)
      .toBe("overleaf.sid=abc!+=\\'\"");
    expect(parseWebAuthInput(String.raw`curl -b 'overleaf.sid=a\u0021'`).cookie).toBe("overleaf.sid=a\\u0021");
  });
  it.each(["\\n", "\\r", "\\t", "\\x00", "\\u007f", "\\U0000001F", "\\uD800", "\\U00110000", "\\x0", "\\q"])(
    "rejects decoded controls and malformed escapes (%s)", escape => {
      expect(() => parseWebAuthInput("curl -H $'Cookie: overleaf.sid=x" + escape + "'")).toThrow();
    },
  );
  it("decodes Chrome caret escaping in a single pass, including literal carets and quoted UA values", () => {
    const raw = String.raw`curl.exe ^"https://uni.example/project^" -b ^"overleaf.sid=s^%^3Aa^%2B^!^^^&^(x^)^" -A ^"UA ^\^"test^\^"^"`;
    expect(parseWebAuthInput(raw)).toEqual({ origin: ref.origin, cookie: "overleaf.sid=s%3Aa%2B!^&(x)", userAgent: 'UA "test"' });
  });
});
