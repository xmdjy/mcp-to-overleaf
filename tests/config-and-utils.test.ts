import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.js";
import { OverleafMcpError } from "../src/overleaf/errors.js";

describe("strict startup configuration", () => {
  it("defaults unset values, normalizes CE origins, canonicalizes allowed roots", () => {
    expect(loadConfig({ OVERLEAF_MCP_HOME: join(tmpdir(), "absent-overleaf-test") })).toMatchObject({
      baseUrl: "https://www.overleaf.com",
      allowShellEscape: false,
      allowLocalCompile: true,
      allowFileCredentials: false,
      defaultProfile: "default",
      timeoutSec: 180,
      logLevel: "info",
      heartbeatMs: 15000,
      buildTtlMs: 3600000,
      changeSetTtlMs: 900000,
    });
    const cfg = loadConfig({
      OVERLEAF_MCP_ALLOWED_ROOTS: tmpdir(),
      OVERLEAF_MCP_BASE_URL: "http://LOCALHOST:8000/",
      OVERLEAF_MCP_ALLOWED_ORIGINS: "https://ce.example, http://localhost:8000",
      OVERLEAF_MCP_ALLOW_LOCAL_COMPILE: "false",
      OVERLEAF_MCP_TIMEOUT_SEC: "1800",
    });
    expect(cfg).toMatchObject({
      baseUrl: "http://localhost:8000",
      allowedRoots: [realpathSync(tmpdir())],
      allowedOrigins: ["https://ce.example", "http://localhost:8000"],
      allowLocalCompile: false,
      timeoutSec: 1800,
    });
  });

  it("derives origins from the nonsecret index only without explicit restrictions", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    try {
      writeFileSync(
        join(dir, "profiles.json"),
        JSON.stringify([
          {
            origin: "https://uni.example",
            profile: "research",
            mode: "web",
            storageBackend: "file",
            updatedAt: Date.now(),
          },
        ]),
        { mode: 0o600 },
      );
      const env = { OVERLEAF_MCP_HOME: dir };
      expect(loadConfig(env).allowedOrigins).toEqual(["https://www.overleaf.com", "https://uni.example"]);
      expect(loadConfig({ ...env, OVERLEAF_MCP_ALLOWED_ORIGINS: "https://ce.example" }).allowedOrigins).toEqual([
        "https://ce.example",
      ]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it.each([
    ["HOME", ""],
    ["HOME", "bad\0path"],
    ["BASE_URL", "http://untrusted.example"],
    ["BASE_URL", "https://me:pass@example.com"],
    ["BASE_URL", "https://example.com/page"],
    ["BASE_URL", "http://localhost.example"],
    ["ALLOWED_ORIGINS", "https://good.example,"],
    ["ALLOWED_ROOTS", "does-not-exist"],
    ["ALLOWED_ROOTS", "package.json"],
    ["ALLOW_LOCAL_COMPILE", "1"],
    ["ALLOW_SHELL_ESCAPE", "TRUE"],
    ["ALLOW_FILE_CREDENTIALS", ""],
    ["DOCKER_IMAGE", " "],
    ["DEFAULT_PROFILE", "../x"],
    ["LOG_LEVEL", "trace"],
    ["TIMEOUT_SEC", "10s"],
    ["TIMEOUT_SEC", "1e2"],
    ["TIMEOUT_SEC", "9"],
    ["HEARTBEAT_MS", "60001"],
    ["BUILD_TTL_MS", "59999"],
    ["CHANGESET_TTL_MS", "3600001"],
  ])("refuses invalid %s = %s", (key, value) => {
    expect(() => loadConfig({ ["OVERLEAF_MCP_" + key]: value })).toThrow(OverleafMcpError);
  });
});

it.each(["OUTCOME_UNKNOWN", "PARTIAL_WRITE"] as const)("forbids retries after %s", code => {
  expect(new OverleafMcpError(code, "unknown", { retryable: true, nextAction: "inspect" })).toMatchObject({
    code,
    retryable: false,
    nextAction: "inspect",
  });
});

import { redact } from "../src/utils/redact.js";
import { createLogger } from "../src/utils/logger.js";
import { runProcess } from "../src/utils/process-runner.js";

it("masks headers, individual session cookies, Git credentials and signed URL parameters", () => {
  const input = [
    "cookie: weird=SECRET; x=SECRET",
    "Set-Cookie: foo=SECRET; Path=/",
    "Authorization: Bearer SECRET",
    "overleaf_session2=SECRET overleaf.sid=SECRET",
    "sharelatex.sid=SECRET; GCLB=SECRET; cf_clearance=SECRET",
    "https://git:SECRET@git.example/paper",
    "x-csrf-token: SECRET",
    '{"csrfToken":"SECRET"}',
    "https://e.test/file?token=SECRET&X-Amz-Signature=SECRET",
    "https://e.test/log?access_token=SECRET&sig=SECRET",
  ].join("\n");
  expect(redact(input)).not.toContain("SECRET");
  expect(redact(input)).toContain("git.example");
});

it("logs JSON to stderr at the requested level and sanitizes nested values", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const logger = createLogger("warn");
    logger.info("ignore");
    logger.error("Authorization: Bearer SECRET", {
      headers: { cookie: "weird=SECRET", Authorization: "SECRET" },
      nested: [{ gitToken: "SECRET", credential: "SECRET", url: "https://e?signature=SECRET" }],
      count: 5,
    });
    expect(stderr).toHaveBeenCalledTimes(1);
    const line = String(stderr.mock.calls[0][0]);
    expect(line).not.toContain("SECRET");
    expect(JSON.parse(line)).toMatchObject({ level: "error", metadata: { count: 5 } });
  } finally {
    stderr.mockRestore();
  }
});

describe("isolated subprocesses", () => {
  it("pipes input without inheriting ambient credentials", async () => {
    vi.stubEnv("OVERLEAF_TOKEN", "SECRET");
    try {
      const child = await runProcess(
        process.execPath,
        ["-e", "process.stdin.pipe(process.stdout); process.stderr.write(process.env.OVERLEAF_TOKEN ?? 'safe')"],
        { input: "some input" },
      );
      expect(child).toMatchObject({ code: 0, stdout: "some input", stderr: "safe" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("enforces the capture ceiling even for stderr", async () => {
    await expect(
      runProcess(process.execPath, ["-e", "process.stderr.write('a'.repeat(5000))"], { maxOutputBytes: 100 }),
    ).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  });
  it("terminates on timeout and supports both early and live abort", async () => {
    const cmd = ["-e", "setInterval(()=>{},5000)"];
    await expect(runProcess(process.execPath, cmd, { timeoutMs: 100 })).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(runProcess(process.execPath, cmd, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: "CANCELLED",
    });
    await expect(runProcess(process.execPath, cmd, { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({
      code: "CANCELLED",
    });
  }, 15000);
});

it("masks signed URL credentials, HTML bootstrap tokens and authorization assignments", () => {
  const raw = [
    "Authorization=Bearer SECRET",
    "https://ce.example/download?X-Amz-Credential=SECRET&X-Amz-Security-Token=SECRET",
    '<meta name="ol-csrfToken" content="SECRET">',
    "<input value='SECRET' name='_csrf'>",
  ];
  for (const line of raw) expect(redact(line)).not.toContain("SECRET");
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    createLogger().info("headers", { "X-CSRF": "SECRET", raw: { toJSON: () => "SECRET" } });
    expect(String(stderr.mock.calls[0][0])).not.toContain("SECRET");
  } finally {
    stderr.mockRestore();
  }
});

it("distinguishes a LaTeX label from diagnostic token assignments", () => {
  const label = "\\ref{fig:token:loss} \\ref{token:loss} \\ref{fig:access-token:loss}";
  expect(redact("oauth_token=PRIVATE ?github_token=PRIVATE personal_access_token=PRIVATE")).not.toContain("PRIVATE");
  expect(redact(label + " token: SECRET refresh_token=SECRET")).toBe(label + " token: [REDACTED] refresh_token=[REDACTED]");
});
