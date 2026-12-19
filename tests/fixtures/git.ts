import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sanitizedEnv } from "../../src/utils/process-runner.js";

function run(cwd: string, args: string[], input?: string | Buffer) {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd, input,
    env: { ...sanitizedEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, ".no-config") },
  }).toString().trim();
}

export function git(cwd: string, ...args: string[]) {
  return run(cwd, args);
}

/** Build a history using Git plumbing, without requiring a user identity, checkout or hooks. */
export function bareRemote(root: string, files: Record<string, string | Buffer> = { "main.tex": "hello" }, branch = "main") {
  const remote = join(root, "remote.git");
  mkdirSync(remote);
  git(remote, "init", "--bare", "--template=", "--initial-branch=" + branch, ".");
  for (const [path, content] of Object.entries(files)) {
    const oid = run(remote, ["hash-object", "-w", "--stdin"], content);
    git(remote, "update-index", "--add", "--cacheinfo", "100644", oid, path);
  }
  const tree = git(remote, "write-tree");
  git(remote, "update-ref", "HEAD", git(remote, "commit-tree", tree, "-m", "initial"));
  return remote;
}
