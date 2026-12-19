import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.js";
import { loadConfig } from "../src/config.js";
import { validateWorkspaceRoot } from "../src/overleaf/policy.js";
import { StateStore } from "../src/overleaf/state-store.js";
import { isPathWithin, validateAllowedPath } from "../src/utils/path-guard.js";
import * as runner from "../src/utils/process-runner.js";

const projectId = "a".repeat(24);
const university = "https://overleaf.university.example";
const cloud = "https://www.overleaf.com";
let root: string, env: { OVERLEAF_MCP_HOME: string; OVERLEAF_MCP_ALLOWED_ROOTS: string };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workspace-aliases-"));
  env = { OVERLEAF_MCP_HOME: join(root, "private"), OVERLEAF_MCP_ALLOWED_ROOTS: root };
  mkdirSync(env.OVERLEAF_MCP_HOME, { mode: 0o700 });
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

// Exercise actual APFS aliases on macOS and an equivalent directory alias
// on case-sensitive test volumes.
function aliasFor(name: string) {
  const alias = join(root, name.toUpperCase());
  if (!existsSync(alias)) symlinkSync(join(root, name), alias, "junction");
  return alias;
}

it("rejects a second workspace at the same directory or a nested directory through an alias", async () => {
  const source = join(root, "tests");
  mkdirSync(source);
  const alias = aliasFor("tests");
  expect(validateAllowedPath(join(alias, "future"), [source])).toBe(join(realpathSync.native(source), "future"));
  await runCli(["projects", "add", "first", projectId, "--local-root", source], env);
  const state = new StateStore(loadConfig(env));
  try {
    const first = state.getBinding("first")!;
    // Some realpath implementations preserve aliases. Directory identity
    // must still catch these when no string prefix matches.
    const otherName = join(root, "other-name");
    symlinkSync(source, otherName, "junction");
    const native = realpathSync.native;
    vi.spyOn(realpathSync, "native").mockImplementation(path => path === otherName ? otherName : native(path));
    for (const localRoot of [alias, join(alias, "future"), otherName, join(otherName, "future")]) {
      expect(() => state.saveBinding({ ...first, alias: "other", projectId: "b".repeat(24), localRoot }))
        .toThrow(expect.objectContaining({ code: "WORKSPACE_BUSY" }));
    }
  } finally {
    state.close();
  }
});

it("compares missing workspace tails according to the volume's case sensitivity", () => {
  mkdirSync(join(root, "tests"));
  const insensitive = existsSync(join(root, "TESTS"));
  expect(isPathWithin(join(root, "Résumé"), join(root, "RE\u0301SUME\u0301", "chapter"))).toBe(insensitive);
  expect(isPathWithin(join(root, "tests"), join(root, "tests-other"))).toBe(false);
  if (!insensitive) {
    mkdirSync(join(root, "TESTS"));
    expect(() => validateAllowedPath(join(root, "TESTS"), [join(root, "tests")])).toThrow();
  }
});

it("excludes private state and future children through aliases even under a broad allowlist", async () => {
  const config = loadConfig(env);
  const alias = aliasFor("private");
  for (const path of [root, alias, join(alias, "manuscript")]) {
    expect(() => validateWorkspaceRoot(config, path)).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
  }
  await expect(runCli(["projects", "add", "private", projectId, "--local-root", alias], env))
    .rejects.toMatchObject({ code: "POLICY_DENIED" });
});

function mixedProfiles() {
  const metadata = { profile: "lab", storageBackend: "file", updatedAt: 1 };
  writeFileSync(join(env.OVERLEAF_MCP_HOME, "profiles.json"), JSON.stringify([
    { ...metadata, mode: "web", origin: cloud },
    { ...metadata, mode: "git", origin: university },
  ]), { mode: 0o600 });
}

it("binds bare IDs at the selected backend's origin and preserves explicit URLs", async () => {
  mixedProfiles();
  await runCli(["projects", "add", "git", projectId, "--profile", "lab", "--sync-backend", "git"], env);
  await runCli(["projects", "add", "web", projectId, "--profile", "lab"], env);
  await runCli(["projects", "add", "url", cloud + "/project/" + projectId, "--profile", "lab", "--sync-backend", "git"], env);
  const state = new StateStore(loadConfig(env));
  try {
    expect(state.getBinding("git")).toMatchObject({ origin: university, syncBackend: "git" });
    expect(state.getBinding("web")).toMatchObject({ origin: cloud, syncBackend: "web" });
    expect(state.getBinding("url")).toMatchObject({ origin: cloud, syncBackend: "git" });
  } finally {
    state.close();
  }
});

it("selects the university Git profile for doctor with or without a bare project ID", async () => {
  mixedProfiles();
  vi.spyOn(runner, "runProcess").mockResolvedValue({ code: 1, stdout: "", stderr: "" });
  for (const args of [[], ["--project", projectId]]) {
    await runCli(["doctor", "--profile", "lab", "--sync-backend", "git", "--json", ...args], env);
    const status = JSON.parse(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0]));
    expect(status).toMatchObject({ origin: university, auth: { git: "configured", web: "unconfigured" } });
    if (args.length) expect(status.project).toMatchObject({ origin: university, projectId });
  }
  await expect(runCli(["doctor", "--sync-backend", "invalid"], env)).rejects.toMatchObject({ code: "INVALID_ARGS" });
});
