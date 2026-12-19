import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../src/config.js";
import { MemoryCredentialStore } from "../src/overleaf/credentials.js";
import { projectKey } from "../src/overleaf/project-resolver.js";
import { readBlob, sha256, storeBlob } from "../src/overleaf/snapshot.js";
import { StateStore } from "../src/overleaf/state-store.js";
import type { ProjectBinding } from "../src/overleaf/types.js";
import { gitRemoteUrl, withGitAuth } from "../src/backends/git/auth.js";
import { GitClient } from "../src/backends/git/client.js";
import { GitBackend } from "../src/backends/git/sync.js";
import * as runner from "../src/utils/process-runner.js";
import { bareRemote, git } from "./fixtures/git.js";

const projectId = "a".repeat(24);
const origin = "https://www.overleaf.com";
const credential = { mode: "git" as const, origin, profile: "default", token: "secret-TEST-git%&$!" };
let root: string, workspace: string, remote: string, mirror: string;
let client: Client | undefined, state: StateStore, config: Config, binding: ProjectBinding;
const key = projectKey({ origin, projectId });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "git mirror ")));
  const repo = join(root, "github");
  workspace = join(repo, "paper");
  mkdirSync(workspace, { recursive: true });
  config = loadConfig({ OVERLEAF_MCP_HOME: join(root, "private"), OVERLEAF_MCP_ALLOWED_ROOTS: repo });
  mirror = join(config.homeDir, "mirrors", sha256(key), "repo");
  remote = join(root, "remote.git");
  state = new StateStore(config);
  binding = {
    alias: "paper", origin, projectId, workspaceId: "bound", localRoot: workspace,
    syncBackend: "git", reviewPolicy: "warn", profile: "default", include: [], exclude: ["supplementary/"],
    roots: [],
  };
  state.saveBinding(binding);
});

async function connect() {
  const { createMcpOverleafServer } = await import("../src/server.js");
  const credentials = new MemoryCredentialStore();
  await credentials.set(credential);
  const server = createMcpOverleafServer({ config, credentials, state, gitRemote: remote });
  const client = new Client({ name: "mirror-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return client;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await client?.close();
  client = undefined;
  state?.close();
  rmSync(root, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>) {
  client ??= await connect();
  const result = await client.callTool({ name: "overleaf_" + name, arguments: { project: "paper", ...args } });
  expect(JSON.stringify(result)).not.toContain(credential.token);
  return result.structuredContent as Record<string, unknown>;
}

const materialize = async () => {
  expect(await call("pull", { action: "materialize" })).toMatchObject({ backend: "git", applied: ["main.tex"] });
};
const preview = async () => {
  const diff = await call("inspect", { view: "diff", direction: "publish" });
  expect(diff).toMatchObject({ transport: "git", changeSetId: expect.any(String), conflicts: [] });
  return diff.changeSetId;
};

it("uses private credential prompts, never embeds the token, and removes the helper after errors", async () => {
  vi.stubEnv(process.platform === "win32" ? "TEMP" : "TMPDIR", root);
  expect(gitRemoteUrl(binding)).toBe("https://git.overleaf.com/" + projectId);
  expect(gitRemoteUrl({ ...binding, origin: "https://lab.example" })).toBe("https://lab.example/git/" + projectId);
  let helper = "";
  await expect(withGitAuth(credential.token, async env => {
    helper = env.GIT_ASKPASS!;
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(readFileSync(helper, "utf8")).not.toContain(credential.token);
    if (process.platform !== "win32") {
      expect(statSync(helper).mode & 0o777).toBe(0o700);
      expect(statSync(dirname(helper)).mode & 0o777).toBe(0o700);
    }
    const response = await runner.runProcess("git", ["-c", "credential.helper=", "credential", "fill"], {
      cwd: root, env, input: "protocol=https\nhost=git.overleaf.com\n\n",
    });
    expect(response.code).toBe(0);
    expect(response.stdout).toContain("username=git");
    expect(response.stdout).toContain("password=" + credential.token);
    expect(response.stderr).not.toContain(credential.token);
    throw new Error("stop");
  })).rejects.toThrow("stop");
  expect(existsSync(dirname(helper))).toBe(false);
});

it("keeps credentials out of argv, config, diagnostics, and logs on authentication errors", async () => {
  const stderr = vi.spyOn(process.stderr, "write");
  const run = runner.runProcessBytes;
  const commands = vi.spyOn(runner, "runProcessBytes").mockImplementation(async (command, args, options) => {
    if (args.includes("ls-remote")) {
      return { code: 128, stdout: Buffer.from(credential.token), stderr: "Authentication failed: " + credential.token };
    }
    return run(command, args, options);
  });
  const backend = new GitBackend(config, credential);
  const failure = await backend.snapshot(binding, new AbortController().signal).catch(error => error);
  expect(failure).toMatchObject({ code: "ACCESS_DENIED" });
  expect(failure.message).not.toContain(credential.token);
  expect(JSON.stringify(failure)).not.toContain(credential.token);
  expect(JSON.stringify(stderr.mock.calls)).not.toContain(credential.token);
  for (const [, args, opts] of commands.mock.calls) {
    expect(JSON.stringify(args)).not.toContain(credential.token);
    if (opts?.env?.GIT_ASKPASS) expect(existsSync(opts.env.GIT_ASKPASS)).toBe(false);
  }
  expect(readFileSync(join(mirror, "config"), "utf8")).not.toContain(credential.token);
});

it("ignores hostile ambient Git settings and round trips binary blobs through a bare master mirror", async () => {
  const bytes = Buffer.from([0xff, 0, 0xd, 0xa, 0xfe]);
  bareRemote(root, { "figures/图.pdf": bytes, "main.tex": "text", "main.aux": "generated" }, "master");
  vi.stubEnv("GIT_DIR", remote);
  vi.stubEnv("GIT_WORK_TREE", workspace);
  vi.stubEnv("GIT_INDEX_FILE", join(remote, "index"));
  const globalConfig = join(root, "global-config");
  writeFileSync(globalConfig, '[url "https://untrusted.invalid/"]\n\tinsteadOf = "' + remote.replaceAll("\\", "\\\\") + '"\n');
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "url.https://untrusted.invalid/.insteadOf");
  vi.stubEnv("GIT_CONFIG_VALUE_0", remote);
  const backend = new GitBackend(config, credential, remote);
  const snap = await backend.snapshot(binding, new AbortController().signal);
  expect(snap).toMatchObject({ branch: "master", backend: "git", gitCommit: git(remote, "rev-parse", "HEAD") });
  expect(snap.entries.map(e => e.path)).toEqual(["figures/图.pdf", "main.tex"]);
  expect(await readBlob(config.homeDir, snap.entries[0].sha256)).toEqual(bytes);
  expect(git(mirror, "rev-parse", "--is-bare-repository")).toBe("true");
  expect(readFileSync(join(mirror, "config"), "utf8")).not.toContain(credential.token);
  expect(readdirSync(workspace)).toEqual([]);
}, 20000);

it("refuses a mirror path redirected to a user repository", async () => {
  bareRemote(root);
  mkdirSync(dirname(mirror), { recursive: true });
  symlinkSync(remote, mirror, "junction");
  const backend = new GitBackend(config, credential, remote);
  await expect(backend.snapshot(binding, new AbortController().signal)).rejects.toMatchObject({ code: "POLICY_DENIED" });
  expect(existsSync(join(remote, "FETCH_HEAD"))).toBe(false);
});

it("refuses local URL rewrites before contacting a different remote", async () => {
  bareRemote(root);
  const alternate = join(root, "other");
  mkdirSync(alternate);
  const target = bareRemote(alternate, { "private.tex": "unrelated" });
  const backend = new GitBackend(config, credential, remote);
  const signal = new AbortController().signal;
  await backend.snapshot(binding, signal);
  git(mirror, "config", "url." + target + ".insteadOf", remote);
  await expect(backend.snapshot(binding, signal)).rejects.toMatchObject({ code: "POLICY_DENIED" });
  expect(git(mirror, "rev-parse", "FETCH_HEAD")).toBe(git(remote, "rev-parse", "HEAD"));
}, 20000);

it("rejects managed symlinks without materializing a link", async () => {
  bareRemote(root, { "main.tex": "../../external" });
  const blob = git(remote, "rev-parse", "HEAD:main.tex");
  git(remote, "update-index", "--cacheinfo", "120000", blob, "main.tex");
  git(remote, "update-ref", "HEAD", git(remote, "commit-tree", git(remote, "write-tree"), "-m", "symlink"));
  expect(await call("pull", { action: "materialize" })).toMatchObject({ error: { code: "INVALID_PATH" } });
  expect(readdirSync(workspace)).toEqual([]);
}, 20000);

it("does not let a new local file displace an excluded remote subtree", async () => {
  bareRemote(root, { "main.tex": "hello", "supplementary/notes.tex": "protected" });
  await materialize();
  writeFileSync(join(workspace, "supplementary"), "replacing a directory");
  expect(await call("publish", { changeSetId: await preview() })).toMatchObject({ error: { code: "POLICY_DENIED" } });
  expect(git(remote, "show", "HEAD:supplementary/notes.tex")).toBe("protected");
}, 20000);

it("keeps an unconfirmed push non-retryable, with its old baseline and consumed change set", async () => {
  bareRemote(root);
  await materialize();
  const original = git(remote, "rev-parse", "HEAD");
  writeFileSync(join(workspace, "main.tex"), "sent");
  const changeSetId = await preview();
  const push = GitClient.prototype.push;
  vi.spyOn(GitClient.prototype, "push").mockImplementationOnce(async function(this: GitClient, branch, commit) {
    await push.call(this, branch, commit);
    vi.spyOn(this, "head").mockRejectedValueOnce(new Error("ref check unavailable"));
  });
  const result = await call("publish", { changeSetId });
  expect(result).toMatchObject({ error: { code: "OUTCOME_UNKNOWN", retryable: false } });
  expect(git(remote, "show", "HEAD:main.tex")).toBe("sent");
  expect(state.getBaseline(key, "main.tex")?.gitCommit).toBe(original);
  expect(await call("publish", { changeSetId })).toEqual(result);
  expect(git(remote, "rev-list", "--count", "HEAD")).toBe("2");
}, 30000);

it("refuses an actual non-fast-forward race between the final HEAD check and push", async () => {
  bareRemote(root);
  const signal = new AbortController().signal;
  const backend = new GitBackend(config, credential, remote);
  const snap = await backend.snapshot(binding, signal);
  const base = snap.entries[0];
  state.recordPull(binding, undefined, [base], []);
  const { changeSetId } = state.createChangeSet({ projectKey: key, direction: "publish", transport: "git", planJson: "{}" });
  const local = { path: base.path, kind: base.kind, sha256: await storeBlob(config.homeDir, Buffer.from("mine")) };
  const other = git(remote, "commit-tree", git(remote, "rev-parse", "HEAD^{tree}"), "-p", "HEAD", "-m", "race");
  const push = GitClient.prototype.push;
  vi.spyOn(GitClient.prototype, "push").mockImplementationOnce(async function(this: GitClient, branch, commit) {
    git(remote, "update-ref", "HEAD", other);
    return push.call(this, branch, commit);
  });
  await expect(backend.publish({
    binding, signal, remote: snap, state, changeSetId,
    changes: [{ path: base.path, base, local, remote: base, status: "outgoing" }],
  })).rejects.toMatchObject({ code: "STALE_BASE" });
  expect(git(remote, "rev-parse", "HEAD")).toBe(other);
  expect(state.getBaseline(key, base.path)?.gitCommit).toBe(snap.gitCommit);
  const { publicationId } = state.getChangeSet(changeSetId)!;
  expect(state.getPublication(publicationId!)?.status).toBe("failed");
}, 20000);

it("preserves the monorepo and unmanaged remote paths, filtering outputs while publishing a vector PDF", async () => {
  const repo = dirname(workspace);
  git(repo, "init", "--template=", "--initial-branch=experiments", ".");
  git(repo, "remote", "add", "origin", "https://github.example/lab/monorepo");
  for (const dir of ["experiments", "checkpoints"]) {
    mkdirSync(join(repo, dir));
    writeFileSync(join(repo, dir, "data"), "unrelated");
  }
  git(repo, "add", "experiments");
  git(repo, "update-ref", "HEAD", git(repo, "commit-tree", git(repo, "write-tree"), "-m", "work"));
  git(repo, "add", "checkpoints");
  const metadata = () => {
    const dir = join(repo, ".git");
    return readdirSync(dir, { recursive: true }).filter(path => statSync(join(dir, path)).isFile())
      .map(path => [path, readFileSync(join(dir, path)).toString("hex")]);
  };
  const before = metadata();
  vi.stubEnv("GIT_DIR", join(repo, ".git"));
  vi.stubEnv("GIT_INDEX_FILE", join(repo, ".git", "index"));
  vi.stubEnv("GIT_WORK_TREE", repo);
  bareRemote(root, { "main.tex": "hello", "supplementary/notes.tex": "unmanaged" });
  const original = git(remote, "rev-parse", "HEAD");
  await materialize();
  expect(readFileSync(join(workspace, "main.tex"), "utf8")).toBe("hello");
  expect(existsSync(join(workspace, "supplementary"))).toBe(false);
  mkdirSync(join(workspace, "figures"));
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 0xff, 0xf0]);
  writeFileSync(join(workspace, "figures", "arch.pdf"), pdf);
  writeFileSync(join(workspace, "main.tex"), "晚安\r\n");
  for (const path of ["main.aux", "main.pdf", ".env", "x.log"]) writeFileSync(join(workspace, path), "ignored");
  const changeSetId = await preview();
  const result = await call("publish", { changeSetId, commitMessage: "Illustrate architecture" });
  expect(result).toMatchObject({ status: "verified", transport: "git" });
  expect(git(remote, "rev-parse", "HEAD^")).toBe(original);
  expect(git(remote, "log", "-1", "--format=%s")).toBe("Illustrate architecture");
  expect(git(remote, "ls-tree", "-r", "--name-only", "HEAD").split("\n")).toEqual([
    "figures/arch.pdf", "main.tex", "supplementary/notes.tex",
  ]);
  expect(git(remote, "show", "HEAD:supplementary/notes.tex")).toBe("unmanaged");
  vi.unstubAllEnvs();
  expect(execFileSync("git", ["show", "HEAD:figures/arch.pdf"], { cwd: remote })).toEqual(pdf);
  expect(execFileSync("git", ["show", "HEAD:main.tex"], { cwd: remote }).toString()).toBe("晚安\r\n");
  const commit = git(remote, "rev-parse", "HEAD");
  expect(state.getBaseline(key, "main.tex")).toMatchObject({ gitCommit: commit, sha256: sha256("晚安\r\n") });
  expect(state.getBaseline(key, "figures/arch.pdf")).toMatchObject({ gitCommit: commit, sha256: sha256(pdf) });
  expect(metadata()).toEqual(before);
}, 30000);

it.each(["protect", "delete", "rename"] as const)("blocks %s before any push", async action => {
  bareRemote(root);
  if (action === "protect") state.saveBinding({ ...binding, reviewPolicy: action });
  await materialize();
  const prior = git(remote, "rev-parse", "HEAD");
  const path = join(workspace, "main.tex");
  if (action === "protect") writeFileSync(path, "new");
  else if (action === "delete") rmSync(path);
  else renameSync(path, join(workspace, "renamed.tex"));
  expect(await call("publish", { changeSetId: await preview() })).toMatchObject({
    error: { code: action === "protect" ? "REVIEW_METADATA_AT_RISK" : "POLICY_DENIED" },
  });
  expect(git(remote, "rev-parse", "HEAD")).toBe(prior);
}, 20000);

it("rejects a coauthor push after preview even when only commit metadata changed", async () => {
  bareRemote(root);
  await materialize();
  writeFileSync(join(workspace, "main.tex"), "local");
  const changeSetId = await preview();
  const other = git(remote, "commit-tree", git(remote, "rev-parse", "HEAD^{tree}"), "-p", "HEAD", "-m", "concurrent");
  git(remote, "update-ref", "HEAD", other);
  expect(await call("publish", { changeSetId })).toMatchObject({ error: { code: "STALE_BASE" } });
  expect(git(remote, "rev-parse", "HEAD")).toBe(other);
  expect(git(remote, "show", "HEAD:main.tex")).toBe("hello");
}, 20000);

it("blocks a monorepo publish while another process owns the canonical project lock", async () => {
  bareRemote(root);
  await materialize();
  writeFileSync(join(workspace, "main.tex"), "mine");
  const changeSetId = await preview();
  const child = spawn(process.execPath, ["-e", `
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.prepare("INSERT INTO project_locks VALUES(?,?,?,?,?)").run(process.argv[2],process.argv[3],process.pid,"other",1);
    process.send("ready");
    process.once("message", () => {
      db.exec("DELETE FROM project_locks WHERE owner='other'");
      db.close();
      process.exit(0);
    });
  `, join(config.homeDir, "state.sqlite"), origin, projectId], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  try {
    expect((await Promise.race([once(child, "message"), exit]))[0]).toBe("ready");
    expect(await call("publish", { project: projectId.toUpperCase(), changeSetId })).toMatchObject({
      error: { code: "PROJECT_BUSY" },
    });
    expect(git(remote, "show", "HEAD:main.tex")).toBe("hello");
  } finally {
    if (child.connected) child.send("release");
    await exit;
  }
  expect(await call("publish", { changeSetId })).toMatchObject({ status: "verified" });
}, 30000);

it("applies only a component-bounded Git directory scope on first pull and subsequent publish", async () => {
  bareRemote(root, { "notes/one.tex": "A", "notes/sub/two.tex": "B", "notes-old/other.tex": "C" });
  const pull = await call("inspect", { view: "diff", direction: "pull", path: "notes/" });
  expect(pull).toMatchObject({ scope: "notes", changes: [{ path: "notes/one.tex" }, { path: "notes/sub/two.tex" }] });
  expect(await call("pull", { action: "apply", changeSetId: pull.changeSetId })).toMatchObject({
    applied: ["notes/one.tex", "notes/sub/two.tex"],
  });
  expect(existsSync(join(workspace, "notes-old/other.tex"))).toBe(false);
  expect(state.getBaseline(key, "notes-old/other.tex")).toBeUndefined();
  writeFileSync(join(workspace, "notes/one.tex"), "A2");
  writeFileSync(join(workspace, "notes/sub/two.tex"), "B2");
  writeFileSync(join(workspace, "notes-draft.tex"), "private");
  const publish = await call("inspect", { view: "diff", path: "notes" });
  expect(await call("publish", { changeSetId: publish.changeSetId })).toMatchObject({
    status: "verified", operations: [{ path: "notes/one.tex" }, { path: "notes/sub/two.tex" }],
  });
  expect(git(remote, "show", "HEAD:notes/one.tex")).toBe("A2");
  expect(git(remote, "show", "HEAD:notes/sub/two.tex")).toBe("B2");
  expect(git(remote, "diff", "--name-only", "HEAD^", "HEAD")).toBe("notes/one.tex\nnotes/sub/two.tex");
}, 30000);

it("rejects directory-to-file pulls before deleting any children", async () => {
  bareRemote(root, { "chapter/body.tex": "text" });
  await call("pull", { action: "materialize" });
  const oid = git(remote, "rev-parse", "HEAD:chapter/body.tex");
  git(remote, "read-tree", "--empty");
  git(remote, "update-index", "--add", "--cacheinfo", "100644", oid, "chapter");
  git(remote, "update-ref", "HEAD", git(remote, "commit-tree", git(remote, "write-tree"), "-p", "HEAD", "-m", "rename"));
  expect(await call("pull", { action: "preview" })).toMatchObject({
    error: { code: "SYNC_CONFLICT", details: { paths: ["chapter"] } },
  });
  expect(readFileSync(join(workspace, "chapter/body.tex"), "utf8")).toBe("text");
});
