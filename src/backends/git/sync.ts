import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { MAX_ASSET_BYTES, MAX_ZIP_UNCOMPRESSED_BYTES, type Config } from "../../config.js";
import { OverleafMcpError } from "../../overleaf/errors.js";
import { assertRemoteOperationAllowed, checkReviewPolicy, createIgnoreMatcher } from "../../overleaf/policy.js";
import { ensurePrivateHome } from "../../overleaf/profiles.js";
import { projectKey } from "../../overleaf/project-resolver.js";
import type { PublishInput } from "../../overleaf/publication.js";
import { classifySource, createSnapshot, readBlob, sha256, storeBlob } from "../../overleaf/snapshot.js";
import type { ProjectBinding, SourceEntry, SourceSnapshot, StoredCredential } from "../../overleaf/types.js";
import { gitRemoteUrl } from "./auth.js";
import { GitClient, type GitHead } from "./client.js";

export interface GitSnapshot extends SourceSnapshot, GitHead {
  backend: "git";
  root?: string;
  compiler?: string;
  historyVersion?: string;
}

function privateMirror(home: string, key: string) {
  let repo = home;
  ensurePrivateHome(repo);
  for (const component of ["mirrors", sha256(key), "repo"]) {
    repo = join(repo, component);
    ensurePrivateHome(repo);
  }
  for (const name of ["HEAD", "config", "objects", "refs", "FETCH_HEAD"]) {
    const stat = lstatSync(join(repo, name), { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))) {
      throw new OverleafMcpError("POLICY_DENIED", "Expected an isolated Git mirror.");
    }
  }
  for (const name of ["commondir", "no-config", "config.worktree", "objects/info/alternates", "objects/info/http-alternates"]) {
    if (lstatSync(join(repo, name), { throwIfNoEntry: false })) {
      throw new OverleafMcpError("POLICY_DENIED", "Unexpected external Git repository configuration.");
    }
  }
  return repo;
}

export class GitBackend {
  constructor(
    private readonly config: Pick<Config, "homeDir" | "timeoutSec">,
    private readonly credential: StoredCredential,
    private readonly remoteOverride?: string,
  ) {}

  private async client(binding: ProjectBinding, signal: AbortSignal) {
    const { token, origin, mode, profile } = this.credential;
    if (!token || mode !== "git" || origin !== binding.origin || profile !== binding.profile) {
      throw new OverleafMcpError("AUTH_REQUIRED", "Git token required for the bound origin and profile.");
    }
    if (binding.syncBackend !== "git" || (this.remoteOverride !== undefined && !isAbsolute(this.remoteOverride))) {
      throw new OverleafMcpError("POLICY_DENIED", "Unexpected Git binding or remote.");
    }
    const client = new GitClient(
      privateMirror(this.config.homeDir, projectKey(binding)), this.remoteOverride ?? gitRemoteUrl(binding),
      token, signal, this.config.timeoutSec * 1000,
    );
    await client.init();
    return client;
  }

  async snapshot(binding: ProjectBinding, signal: AbortSignal): Promise<GitSnapshot> {
    const client = await this.client(binding, signal);
    const head = await client.fetch();
    const ignore = createIgnoreMatcher(binding);
    const managed = (await client.tree(head.gitCommit)).filter(entry => !ignore(entry.path));
    let remaining = MAX_ZIP_UNCOMPRESSED_BYTES;
    for (const { mode, size } of managed) {
      if (mode !== "100644" && mode !== "100755") {
        throw new OverleafMcpError("INVALID_PATH", "Managed Git paths must be regular files.");
      }
      if (!Number.isSafeInteger(size) || size > MAX_ASSET_BYTES || size > remaining) {
        throw new OverleafMcpError("OUTPUT_LIMIT_EXCEEDED", "Git source exceeds the byte limit.");
      }
      remaining -= size;
    }
    const entries: SourceEntry[] = [];
    for await (const { entry: { path, size }, bytes } of client.blobs(managed)) {
      const hash = await storeBlob(this.config.homeDir, bytes);
      entries.push({ path, size, kind: classifySource(path), sha256: hash, gitCommit: head.gitCommit });
    }
    return { ...createSnapshot(projectKey(binding), "git", entries), ...head, backend: "git" };
  }

  async publish(input: PublishInput<GitSnapshot>): Promise<void> {
    const { remote, binding, changes, signal, state, changeSetId, commitMessage } = input;
    checkReviewPolicy(binding.reviewPolicy, true);
    if (projectKey(binding) !== remote.projectKey || changes.some(c => c.status.endsWith("conflict"))) {
      throw new OverleafMcpError("SYNC_CONFLICT", "Resolve conflicting Git paths before publishing.");
    }
    const ignore = createIgnoreMatcher(binding);
    const edits = changes.filter(c => c.status === "outgoing").map(({ path, local }) => {
      if (!local) assertRemoteOperationAllowed("delete");
      if (!local || path !== local.path || ignore(path)) {
        throw new OverleafMcpError("POLICY_DENIED", "Unexpected Git update path.");
      }
      return local;
    });
    if (!edits.length) throw new OverleafMcpError("INVALID_ARGS", "No Git updates to publish.");
    const client = await this.client(binding, signal);
    const { homeDir } = this.config;
    async function* updates() {
      for (const entry of edits) yield { path: entry.path, bytes: await readBlob(homeDir, entry.sha256) };
    }
    const commit = await client.candidate(remote.gitCommit, updates(), commitMessage ?? "Publish Overleaf changes");
    await client.assertHead(remote);
    if (signal.aborted) throw new OverleafMcpError("CANCELLED", "Cancelled before Git push.");
    const { publicationId } = state.createPublication(changeSetId, edits.map(({ path }) => ({ path, kind: "git_push" })));
    state.updateGitPublication(publicationId, "in_flight");
    try {
      await client.push(remote.branch, commit);
    } catch (error) {
      if (error instanceof OverleafMcpError && ["STALE_BASE", "ACCESS_DENIED"].includes(error.code)) {
        state.updateGitPublication(publicationId, "failed", [], error.code);
        throw error;
      }
      // The peer may have accepted the update before the connection failed.
      // Only a matching ref on a fresh read can establish success.
    }
    try {
      await client.assertHead({ branch: remote.branch, gitCommit: commit });
    } catch {
      state.updateGitPublication(publicationId, "unknown", [], "OUTCOME_UNKNOWN");
      throw new OverleafMcpError("OUTCOME_UNKNOWN", "Unable to confirm the Git push. Pull to reconcile.");
    }
    state.updateGitPublication(publicationId, "verified", edits.map(entry => ({ ...entry, gitCommit: commit })));
  }
}
