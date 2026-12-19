import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { MAX_ASSET_BYTES, MAX_ZIP_ENTRIES } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { assertNoCaseCollisions, validateProjectRelativePath } from "../../utils/path-guard.js";
import { runProcessBytes, type ProcessOptions } from "../../utils/process-runner.js";
import { gitEnvironment, withGitAuth } from "./auth.js";

export interface GitHead {
  gitCommit: string;
  branch: string;
}

export interface GitEntry {
  path: string;
  mode: string;
  oid: string;
  size: number;
}

function invalid(): never {
  throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Unexpected Git response.");
}

function objectId(output: Buffer) {
  const id = output.toString().trim();
  if (!/^[0-9a-f]{40}$/.test(id)) invalid();
  return id;
}

function stale(): never {
  throw new OverleafMcpError("STALE_BASE", "The Git branch changed. Preview the changes again.");
}

/** Commands run in an explicit bare repository, never in the caller's workspace. */
export class GitClient {
  constructor(
    private readonly repo: string,
    private readonly remote: string,
    private readonly token: string,
    private readonly signal: AbortSignal,
    private readonly timeoutMs: number,
  ) {}

  private async run(args: string[], options: Pick<ProcessOptions, "input" | "maxOutputBytes"> = {}, env = gitEnvironment(this.repo)) {
    const result = await runProcessBytes("git", [
      "--git-dir=.", "--no-replace-objects", "-c", "core.hooksPath=" + join(this.repo, "disabled-hooks"),
      "-c", "credential.helper=", "-c", "credential.username=git", "-c", "http.followRedirects=false",
      "-c", "user.name=mcp-to-overleaf", "-c", "user.email=mcp-to-overleaf@localhost", ...args,
    ], { ...options, cwd: this.repo, env, signal: this.signal, timeoutMs: this.timeoutMs });
    if (result.code === 0) return result.stdout;
    // Both channels can contain arbitrary text from the remote. Never forward them.
    if (args[0] === "push" && /\[rejected\].*(?:non-fast-forward|fetch first)/i.test(result.stdout.toString())) stale();
    if (/Authentication failed|access denied|returned error: (401|403)/i.test(result.stderr)) {
      throw new OverleafMcpError("ACCESS_DENIED", "Git authentication failed. Check your Git token and project access.");
    }
    if (args[0] === "push" && result.stdout.includes("[remote rejected]")) {
      throw new OverleafMcpError("ACCESS_DENIED", "The Git server rejected the update.");
    }
    if (["ls-remote", "fetch", "push"].includes(args[0])) {
      throw new OverleafMcpError("NETWORK_ERROR", "Cannot communicate with the Git bridge.");
    }
    throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Git could not process the private mirror.");
  }

  private contact(args: string[]) {
    if (isAbsolute(this.remote)) {
      // Injected local repositories never receive credentials.
      return this.run(args, {}, { ...gitEnvironment(this.repo), GIT_ALLOW_PROTOCOL: "file" });
    }
    return withGitAuth(this.token, env => this.run(args, {}, {
      ...env, GIT_ALLOW_PROTOCOL: new URL(this.remote).protocol.slice(0, -1),
    }));
  }

  async init() {
    if (!existsSync(join(this.repo, "config"))) {
      await this.run(["init", "--bare", "--template=", "."]);
    }
    // Only Git's bare-init defaults belong in this file. Local insteadOf,
    // includes, HTTP settings or credential helpers could reroute a token.
    const data = await this.run(["config", "--file=config", "--no-includes", "--null", "--list"]);
    const allowed = /^core\.(?:repositoryformatversion\n0|bare\ntrue|(?:filemode|symlinks|ignorecase|precomposeunicode|logallrefupdates)\n(?:true|false))$/;
    const entries = data.toString().split("\0").filter(Boolean);
    if (!entries.includes("core.bare\ntrue") || entries.some(entry => !allowed.test(entry))) {
      throw new OverleafMcpError("POLICY_DENIED", "Unexpected local configuration in the private mirror.");
    }
  }

  async head(): Promise<GitHead> {
    const refs = await this.contact(["ls-remote", "--symref", this.remote, "HEAD", "refs/heads/main", "refs/heads/master"]);
    const lines = refs.toString().trim().split("\n");
    const symref = lines.find(line => line.startsWith("ref: ") && line.endsWith("\tHEAD"))?.slice(5, -5);
    const head = lines.find(line => /^[0-9a-f]{40}\tHEAD$/.test(line))?.slice(0, 40);
    const candidates = lines.flatMap(line => {
      const match = /^([0-9a-f]{40})\trefs\/heads\/(main|master)$/.exec(line);
      if (!match || (symref && symref !== "refs/heads/" + match[2]) || (head && head !== match[1])) return [];
      return [{ gitCommit: match[1], branch: match[2] }];
    });
    if (candidates.length !== 1) {
      throw new OverleafMcpError("PROTOCOL_UNSUPPORTED", "Expected a unique main or master default branch.");
    }
    return candidates[0];
  }

  async assertHead(expected: GitHead) {
    const current = await this.head();
    if (current.branch !== expected.branch || current.gitCommit !== expected.gitCommit) stale();
  }

  async fetch() {
    const head = await this.head();
    await this.contact(["fetch", "--no-tags", "--no-recurse-submodules", "--no-auto-gc", this.remote, "refs/heads/" + head.branch]);
    const fetched = objectId(await this.run(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]));
    if (fetched !== head.gitCommit) stale();
    await this.run(["update-ref", "refs/remotes/overleaf/" + head.branch, fetched]);
    return head;
  }

  async tree(revision: string): Promise<GitEntry[]> {
    const bytes = await this.run(["ls-tree", "-r", "-z", "-l", revision]);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new OverleafMcpError("INVALID_PATH", "Git tree contains a non-UTF-8 path.");
    }
    const entries: GitEntry[] = [];
    for (const line of text.split("\0")) {
      if (!line) continue;
      if (entries.length >= MAX_ZIP_ENTRIES) {
        throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Too many project entries in the Git tree.");
      }
      const match = /^(\d{6}) (?:blob|commit) ([a-f0-9]{40}) +(-|\d+)\t(.+)$/s.exec(line);
      if (!match || match[4].includes("\\")) invalid();
      const [, mode, oid, size, path] = match;
      entries.push({ path: validateProjectRelativePath(path), mode, oid, size: Number(size) });
    }
    assertNoCaseCollisions(entries.map(entry => entry.path));
    return entries;
  }

  /** Request raw blobs by object ID. Neither attributes nor checkout filters run. */
  async *blobs(entries: GitEntry[]) {
    let first = 0;
    while (first < entries.length) {
      let end = first + 1, total = entries[first].size;
      while (end < entries.length && total + entries[end].size <= MAX_ASSET_BYTES) total += entries[end++].size;
      const batch = entries.slice(first, end);
      const output = await this.run(["cat-file", "--batch"], {
        input: batch.map(e => e.oid + "\n").join(""), maxOutputBytes: total + 80 * batch.length,
      });
      let cursor = 0;
      for (const entry of batch) {
        const header = entry.oid + " blob " + entry.size + "\n";
        if (output.toString("utf8", cursor, cursor + header.length) !== header) invalid();
        cursor += header.length;
        const bytes = output.subarray(cursor, cursor + entry.size);
        cursor += entry.size;
        if (output[cursor++] !== 10) invalid();
        yield { entry, bytes };
      }
      if (cursor !== output.length) invalid();
      first = end;
    }
  }

  /** Start with the complete fetched tree, including files outside the managed set. */
  async candidate(parent: string, updates: AsyncIterable<{ path: string; bytes: Buffer }>, message: string) {
    const scratch = await mkdtemp(join(this.repo, "stage-"));
    const env = { ...gitEnvironment(this.repo), GIT_INDEX_FILE: join(scratch, "index") };
    try {
      const expected = new Map((await this.tree(parent)).map(entry => [entry.path, entry]));
      await this.run(["read-tree", parent], {}, env);
      let index = "";
      for await (const { path, bytes } of updates) {
        const mode = expected.get(path)?.mode ?? "100644";
        const oid = objectId(await this.run(["hash-object", "-w", "--stdin"], { input: bytes }));
        index += mode + " blob " + oid + "\t" + path + "\0";
        expected.set(path, { path, mode, oid, size: bytes.length });
      }
      await this.run(["update-index", "-z", "--index-info"], { input: index }, env);
      const tree = objectId(await this.run(["write-tree"], {}, env));
      // A file/directory collision could otherwise evict an unmanaged path from the index.
      const actual = await this.tree(tree);
      if (actual.length !== expected.size || actual.some(e => {
        const target = expected.get(e.path);
        return target?.oid !== e.oid || target.mode !== e.mode;
      })) {
        throw new OverleafMcpError("POLICY_DENIED", "Candidate would replace an unmanaged Git path.");
      }
      return objectId(await this.run(["commit-tree", tree, "-p", parent], { input: message + "\n" }));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async push(branch: string, commit: string) {
    await this.contact(["push", "--porcelain", this.remote, commit + ":refs/heads/" + branch]);
  }
}
