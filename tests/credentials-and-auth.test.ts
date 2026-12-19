import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";
import {
  createCredentialStore,
  FileCredentialStore,
  MemoryCredentialStore,
  NativeCredentialStore,
  parseWebAuthInput,
} from "../src/overleaf/credentials.js";
import { runAuth } from "../src/cli/auth.js";

const origin = "https://uni.example";
const ref = { origin, profile: "lab", mode: "web" } as const;
const credential = {
  ...ref,
  cookie: "overleaf.sid=fake-secret",
  userAgent: "Agent/1",
  accountEmail: "alice@example.org",
};
const dirs: string[] = [];
function config() {
  const home = mkdtempSync(join(tmpdir(), "credentials-"));
  dirs.push(home);
  return loadConfig({ OVERLEAF_MCP_HOME: home });
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("paste formats", () => {
  it("extracts quoted POSIX cookies and headers without executing a command", () => {
    const raw =
      "curl 'https://UNI.example:443/project?id=abc' \\\n  -b 'overleaf.sid=a%20b; GCLB=g' \\\n  -H 'user-agent: UA (X)'";
    expect(parseWebAuthInput(raw)).toEqual({ origin, cookie: "overleaf.sid=a%20b; GCLB=g", userAgent: "UA (X)" });
    expect(parseWebAuthInput("curl --cookie='sharelatex.sid=ab==' -A 'UA'")).toEqual({
      cookie: "sharelatex.sid=ab==",
      userAgent: "UA",
    });
  });
  it("recognizes windows cmd caret quotes and line continuations", () => {
    const raw =
      'curl.exe ^"https://uni.example/project^" ^\r\n  -H ^"Cookie: overleaf_session2=one; cf_clearance=x^" ^\r\n -H ^"User-Agent: Browser 1^"';
    expect(parseWebAuthInput(raw)).toEqual({
      origin,
      cookie: "overleaf_session2=one; cf_clearance=x",
      userAgent: "Browser 1",
    });
  });
  it("keeps valid cookie pairs and recognizes padded session values for CE", () => {
    expect(parseWebAuthInput("Cookie: overleaf.sid=a=b; broken; =c; bad=; GCLB=5; cf_clearance=z").cookie).toBe(
      "overleaf.sid=a=b; GCLB=5; cf_clearance=z",
    );
    expect(parseWebAuthInput("ab==").cookie).toBe("overleaf_session2=ab==");
    expect(parseWebAuthInput("abc", { cookieName: "overleaf.sid" }).cookie).toBe("overleaf.sid=abc");
  });
  it.each([
    "",
    "Cookie: bad; empty=",
    "curl https://uni.example",
    "Cookie: x=a\r\nEvil: b",
    "curl https://one.example -b x=y https://two.example",
    "curl http://uni.example -b x=y",
  ])("rejects missing cookies, header injection and unsafe origins", raw => {
    expect(() => parseWebAuthInput(raw)).toThrow();
  });
});

describe("credential stores", () => {
  it("isolates origin, profile and mode and avoids leaking mutable references", async () => {
    const store = new MemoryCredentialStore();
    await store.set(credential);
    const value = await store.get(ref);
    value!.cookie = "changed";
    expect(await store.get({ ...ref, origin: "https://UNI.example:443/" })).toEqual(credential);
    expect(await store.get({ ...ref, origin: "https://two.example" })).toBeUndefined();
    expect(await store.get({ ...ref, profile: "other" })).toBeUndefined();
    expect(await store.get({ ...ref, mode: "git" })).toBeUndefined();
    expect(JSON.stringify(await store.list())).not.toContain("fake-secret");
  });
  it("requires explicit file opt-in for writes and reads, enforces modes and indexes metadata only", async () => {
    const cfg = config();
    expect(() => new FileCredentialStore(cfg)).toThrow();
    const store = createCredentialStore(cfg, true);
    await store.set(credential);
    const path = join(cfg.homeDir, "profiles.json");
    const index = readFileSync(path, "utf8");
    expect(JSON.parse(index)).toEqual([
      { ...ref, accountEmail: credential.accountEmail, storageBackend: "file", updatedAt: expect.any(Number) },
    ]);
    expect(index).not.toContain("fake-secret");
    if (process.platform !== "win32") {
      expect(statSync(cfg.homeDir).mode & 0o777).toBe(0o700);
      for (const file of [path, join(cfg.homeDir, "credentials.json")]) expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    await expect(createCredentialStore(cfg).get(ref)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    const reopened = createCredentialStore({ ...cfg, allowFileCredentials: true });
    expect(await reopened.get(ref)).toEqual(credential);
    await reopened.delete(ref);
    expect(await store.get(ref)).toBeUndefined();
    expect(await reopened.list()).toEqual([]);
    expect(JSON.parse(readFileSync(join(cfg.homeDir, "credentials.json"), "utf8"))).toEqual({});
  });
  it.skipIf(process.platform === "win32")("refuses symlinked credential files", async () => {
    const cfg = config();
    const other = join(cfg.homeDir, "other");
    writeFileSync(other, "{}", { mode: 0o600 });
    symlinkSync(other, join(cfg.homeDir, "credentials.json"));
    await expect(createCredentialStore(cfg, true).set(credential)).rejects.toMatchObject({ code: "POLICY_DENIED" });
    expect(readFileSync(other, "utf8")).toBe("{}");
  });
  it.skipIf(process.platform === "win32")("refuses reads through a substituted private directory", async () => {
    const cfg = config();
    await createCredentialStore(cfg, true).set(credential);
    const alias = join(config().homeDir, "link");
    symlinkSync(cfg.homeDir, alias, "dir");
    await expect(createCredentialStore({ ...cfg, homeDir: alias }, true).get(ref)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
  });
  it("never falls back to plaintext after an unconfirmed Keychain save", async () => {
    const cfg = config();
    const store = new NativeCredentialStore(
      { ...cfg, allowFileCredentials: true },
      {
        platform: "darwin",
        run: async () => ({ code: 0, stdout: "", stderr: "" }),
      },
    );
    await expect(store.set(credential)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN", retryable: false });
    expect(existsSync(join(cfg.homeDir, "credentials.json"))).toBe(false);
  });
  it("supports explicitly enabled headless fallback only when native storage is unavailable", async () => {
    const cfg = config();
    const missing = {
      platform: "linux" as const,
      run: async () => {
        throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Missing secret-tool.");
      },
    };
    await expect(new NativeCredentialStore(cfg, missing).set(credential)).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
    });
    expect(existsSync(join(cfg.homeDir, "credentials.json"))).toBe(false);
    const enabled = new NativeCredentialStore({ ...cfg, allowFileCredentials: true }, missing);
    await enabled.set(credential);
    expect(await enabled.get(ref)).toEqual(credential);
    expect(await enabled.list()).toMatchObject([{ storageBackend: "file" }]);
  });
  it.each(["darwin", "linux", "win32"] as const)(
    "pipes all %s secrets over stdin and never downgrades an indexed credential",
    async platform => {
      const cfg = config();
      if (platform === "win32") vi.stubEnv("SystemRoot", "D:\\Windows");
      const calls: { command: string; args: string[]; input?: string }[] = [];
      let value = "";
      const native = new NativeCredentialStore(cfg, {
        platform,
        run: async (command, args, options) => {
          expect(options?.cwd).toBe(cfg.homeDir);
          const input = options?.input;
          calls.push({ command, args, input });
          if (platform === "win32") {
            if (args.at(-1)?.includes("::Protect(")) value = input!;
            return { code: 0, stdout: input === value ? "ZW5jcnlwdGVk" : value, stderr: "" };
          }
          if (input) value = platform === "linux" ? input : input.trim().split(" ").at(-1)!;
          return { code: 0, stdout: input ? "" : value, stderr: "" };
        },
      });
      await native.set(credential);
      expect(await native.get(ref)).toEqual(credential);
      expect(value).toBeTruthy();
      if (platform === "darwin") expect(calls[0]).toMatchObject({ command: "/usr/bin/security", args: ["-i"] });
      if (platform === "linux") expect(calls[0].command).toBe("secret-tool");
      if (platform === "win32") {
        expect(calls[0].command).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        expect(calls[0].args.join(" ")).toContain("CurrentUser");
      }
      const argv = JSON.stringify(calls.map(c => c.args));
      expect(argv).not.toContain(value);
      expect(argv).not.toContain("fake-secret");
      const unavailable = new NativeCredentialStore(
        { ...cfg, allowFileCredentials: true },
        {
          platform,
          run: async () => ({ code: 1, stdout: "", stderr: "fake-secret" }),
        },
      );
      await expect(unavailable.set(credential)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
      await expect(createCredentialStore(cfg, true).set(credential)).rejects.toMatchObject({ code: "POLICY_DENIED" });
      expect(existsSync(join(cfg.homeDir, "credentials.json"))).toBe(false);
    },
  );
});

describe("auth CLI", () => {
  it.each([true, false])("keeps input hidden and restores the terminal (TTY=%s)", async isTTY => {
    const cfg = config();
    const stream = Object.assign(new PassThrough(), { isTTY, setRawMode: vi.fn() });
    vi.spyOn(process, "stdin", "get").mockReturnValue(stream as unknown as typeof process.stdin);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const write = vi.fn();
    const args = ["--mode", "git", "--file-store"];
    if (!isTTY) {
      await expect(runAuth(args, cfg, { write })).rejects.toMatchObject({ code: "INVALID_ARGS" });
      args.push("--stdin");
    }
    const auth = runAuth(args, cfg, { write });
    stream.end("fake-secret\n");
    await auth;
    if (isTTY) expect(stream.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(JSON.stringify([err.mock.calls, write.mock.calls])).not.toContain("fake-secret");
    expect(write.mock.calls[0][0]).toContain("file");
    if (process.platform === "win32") {
      expect(write.mock.calls[0][0]).toContain("Windows ACL");
      expect(write.mock.calls[0][0]).not.toContain("0600");
    }
    const persisted = await createCredentialStore(cfg, true).get({
      origin: cfg.baseUrl,
      profile: "default",
      mode: "git",
    });
    expect(persisted?.token).toBe("fake-secret");
  });
  it("verifies inferred origin with the parsed cookie before persistence, then supports status and logout", async () => {
    const cfg = config();
    const store = new MemoryCredentialStore();
    const lines: string[] = [];
    const opts = {
      store,
      write: (line: string) => lines.push(line),
      readSecret: async () => "curl https://uni.example/project -b 'overleaf.sid=fake-secret' -A Agent/1",
      transport: {
        request: async ({ origin: host, path, headers }: { origin: string; path: string; headers?: HeadersInit }) => {
          expect(await store.list()).toHaveLength(0);
          expect(host).toBe(origin);
          expect(path).toBe("/project");
          expect(new Headers(headers).get("cookie")).toBe(credential.cookie);
          return {
            status: 200,
            headers: new Headers(),
            body: Buffer.from(
              '<meta name="ol-csrfToken" content="csrf-secret"><meta name="ol-user" content=\'{"email":"alice@example.org","_id":"123"}\'>',
            ),
          };
        },
      },
    };
    await runAuth(["--profile", "lab", "--stdin"], cfg, opts);
    expect(await store.get(ref)).toEqual(credential);
    await runAuth(["status"], cfg, opts);
    expect(lines.join(" ")).toContain("alice@example.org");
    await runAuth(["logout", "--profile", "lab", "--base-url", origin], cfg, opts);
    expect(await store.list()).toEqual([]);
    expect(lines.join(" ")).not.toMatch(/fake-secret|csrf-secret/);
  });
  it("rejects secret options without echoing them or accepting unverified sessions", async () => {
    const cfg = config();
    const store = new MemoryCredentialStore();
    const opts = {
      store,
      readSecret: async () => "curl https://uni.example/project -b 'overleaf.sid=fake-secret'",
      transport: {
        request: async () => {
          throw new OverleafMcpError("AUTH_EXPIRED", "Expired session.");
        },
      },
    };
    for (const arg of ["--cookie", "--token", "--password", "--session"]) {
      await expect(runAuth([arg + "=fake-secret"], cfg, opts)).rejects.toMatchObject({
        code: "INVALID_ARGS",
        message: expect.not.stringContaining("fake-secret"),
      });
    }
    await expect(runAuth(["--stdin"], cfg, opts)).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
    await expect(runAuth(["--base-url", "https://other.example"], cfg, opts)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    await expect(runAuth([], { ...cfg, allowedOriginsExplicit: true }, opts)).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    expect(await store.list()).toEqual([]);
  });
  it("accepts git secrets only via hidden input and never prints them", async () => {
    const cfg = config(),
      store = new MemoryCredentialStore();
    const lines: string[] = [];
    await runAuth(["--mode", "git", "--stdin"], cfg, {
      store,
      readSecret: async () => "fake-secret\n",
      write: line => lines.push(line),
    });
    expect(await store.get({ origin: cfg.baseUrl, profile: "default", mode: "git" })).toMatchObject({
      token: "fake-secret",
    });
    expect(lines.join(" ")).not.toContain("fake-secret");
  });
});

it("logs out the inferred CE origin and refuses an ambiguous logout", async () => {
  const cfg = config(),
    store = new MemoryCredentialStore();
  const write = vi.fn(),
    args = ["logout", "--profile", "lab"];
  await store.set(credential);
  await runAuth(args, cfg, { store, write });
  expect(await store.list()).toHaveLength(0);
  await expect(runAuth(args, cfg, { store, write })).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  await store.set(credential);
  await store.set({ ...credential, origin: cfg.baseUrl });
  await expect(runAuth(args, cfg, { store, write })).rejects.toMatchObject({ code: "AMBIGUOUS_PROJECT" });
  expect(await store.list()).toHaveLength(2);
});

it("unescapes encoded Windows cURL sessions without changing literal POSIX carets", () => {
  const cmd = 'curl ^"https://uni.example/project^" -b ^"overleaf.sid=s^%^3Aabc^%2Bdef^"';
  expect(parseWebAuthInput(cmd).cookie).toBe("overleaf.sid=s%3Aabc%2Bdef");
  expect(parseWebAuthInput("curl -b 'overleaf.sid=s^%2B'").cookie).toBe("overleaf.sid=s^%2B");
});
