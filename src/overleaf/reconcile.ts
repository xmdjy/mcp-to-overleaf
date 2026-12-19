import { lstatSync } from "node:fs";
import { link, mkdtemp, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MAX_ASSET_BYTES } from "../config.js";
import { assertNoCaseCollisions } from "../utils/path-guard.js";
import { classifySystemError, OverleafMcpError, type OverleafErrorCode } from "./errors.js";
import { createIgnoreMatcher, PULL_STAGING_PREFIX } from "./policy.js";
import { readBlob, readRegularFile, sha256, workspaceFile, workspaceTarget } from "./snapshot.js";
import type { PullIntent, StateStore } from "./state-store.js";
import type { ProjectBinding, SourceEntry, SourceSnapshot } from "./types.js";

export interface Change {
  path: string;
  status: "converged" | "incoming" | "outgoing" | "conflict" | "first_association_conflict";
  base?: SourceEntry;
  local?: SourceEntry;
  remote?: SourceEntry;
}

/** Matching bytes do not authorize editing a replacement Web entity at the same path. */
export function replacedEntity({ base, remote }: Pick<Change, "base" | "remote">): boolean {
  return !!(base && remote && (base.docId || base.fileId) &&
    (base.kind !== remote.kind || base.docId !== remote.docId || base.fileId !== remote.fileId));
}

export function reconcile(
  baselines: SourceEntry[],
  local: SourceSnapshot,
  remote: SourceSnapshot,
  { associated = baselines.length > 0 }: { associated?: boolean } = {},
): Change[] {
  const index = (entries: SourceEntry[]) => new Map(entries.map(entry => [entry.path, entry]));
  const bases = index(baselines);
  const locals = index(local.entries);
  const remotes = index(remote.entries);
  const web = remote.backend === "web";
  const paths = new Set([...bases.keys(), ...locals.keys(), ...remotes.keys()]);
  assertNoCaseCollisions(paths);
  return [...paths].sort().map(path => {
    const base = bases.get(path);
    const local = locals.get(path);
    const remote = remotes.get(path);
    const webDoc = web && (remote ?? base ?? local)?.kind === "doc";
    const hash = (file?: SourceEntry) => (webDoc ? file?.webTextSha256 : undefined) ?? file?.sha256;
    // Matching a missing base distinguishes an addition from a deletion.
    let status: Change["status"];
    if (hash(local) === hash(remote)) status = "converged";
    else if (!associated && locals.size > 0) status = "first_association_conflict";
    else if (hash(local) === hash(base)) status = "incoming";
    else if (hash(remote) === hash(base) && !replacedEntity({ base, remote })) status = "outgoing";
    else status = "conflict";
    return { path, status, base, local, remote };
  });
}

function stale(): never {
  throw new OverleafMcpError("STALE_BASE", "Workspace changed since the pull was previewed.");
}

interface ApplyFailure {
  path: string;
  code: OverleafErrorCode;
  recoveryPath?: string;
}

interface PullJournal {
  state: Pick<StateStore, "beginPullFile" | "pendingPull" | "clearPullFile" | "recordPull">;
  binding: ProjectBinding;
  remoteRoot?: string;
  remoteCompiler?: string;
}

// Device and inode can exceed Number.MAX_SAFE_INTEGER, especially on Windows.
function identity(path: string, directory = false) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (directory ? !stat.isDirectory() : !stat.isFile()) stale();
  return stat.dev + ":" + stat.ino;
}

async function verify(path: string, id: string, hash: string) {
  if (identity(path) !== id || sha256(await readRegularFile(path, MAX_ASSET_BYTES)) !== hash ||
      identity(path) !== id) stale();
}

function partial(path: string, recoveryPath: string): never {
  throw new OverleafMcpError("PARTIAL_WRITE", "Pull interrupted. The workspace needs recovery before further use.", {
    nextAction: "Retry workspace access to recover. If a file has changed, preserve both versions and inspect the recovery path.",
    details: { path, recoveryPath },
  });
}

/**
 * Either finish a verified install or restore a displaced original. Never replace
 * an editor's new file. A crash during recovery can replay the same checks.
 */
async function finishFile(root: string, intent: PullIntent, journal: PullJournal | undefined, recovering: boolean) {
  const { path, stage, stageId, previousId, previousHash, incomingId, remote } = intent;
  const target = workspaceTarget(root, path);
  if (!stage.startsWith(PULL_STAGING_PREFIX) || /[\\/]/.test(stage) || (remote && remote.path !== path)) stale();
  const dir = join(dirname(target), stage);
  const next = join(dir, "incoming");
  const previous = join(dir, "previous");
  try {
    const directory = identity(dir, true);
    if (directory && directory !== stageId) stale();
    const current = identity(target);
    const saved = identity(previous);
    const staged = identity(next);
    if ((saved && saved !== previousId) || (staged && staged !== incomingId)) stale();
    // Neither a completed replacement nor a safe rollback is provable.
    if (previousId && remote && !current && !saved) stale();

    // Only remove a second name when both names identify the journaled
    // file. All content reads below still require exactly one hard link.
    if (staged && staged === current) await unlink(next);
    if (saved && saved === current) {
      await unlink(previous);
      await verify(target, saved, previousHash!);
    }
    const installed = remote ? current === incomingId : !current && (!recovering || !saved);
    if (installed && remote) await verify(target, incomingId, remote.sha256);
    if (!installed && !recovering) stale();
    if (saved && saved !== current) {
      await verify(previous, saved, previousHash!);
      if (!installed) {
        // A rename completed but the new file was never linked. link() is
        // exclusive, even if a coauthoring editor recreates the destination.
        if (current) stale();
        await link(previous, target);
      }
      await unlink(previous);
    }
    if (staged && staged !== current) {
      await verify(next, incomingId, remote?.sha256 ?? sha256(""));
      await unlink(next);
    }
    if (directory) await rmdir(dir);
    if (installed && identity(target) !== (remote ? incomingId : undefined)) stale();
    if (journal) {
      const { state, binding } = journal;
      if (installed) {
        // Clear the intent in the same transaction as the per-file baseline.
        state.recordPull(binding, intent.remoteRoot, remote ? [remote] : [], remote ? [] : [path],
          [], intent.remoteCompiler, intent);
      } else {
        state.clearPullFile(binding, intent);
      }
    }
    return installed;
  } catch {
    partial(path, lstatSync(dir, { throwIfNoEntry: false }) ? dir : target);
  }
}

/** Called under the project lock, after rechecking the bound workspace allowlist. */
export async function recoverPull(root: string, journal: PullJournal) {
  const recovered: { path: string; applied: boolean }[] = [];
  for (const intent of journal.state.pendingPull(journal.binding)) {
    const applied = await finishFile(root, intent, journal, true);
    recovered.push({ path: intent.path, applied });
  }
  return recovered;
}

async function applyFile(homeDir: string, root: string, { path, base, local, remote }: Change, journal?: PullJournal) {
  if (createIgnoreMatcher()(path)) throw new OverleafMcpError("POLICY_DENIED", "Cannot apply excluded files.");
  const webDoc = journal?.binding.syncBackend !== "git" && (remote ?? base)?.kind === "doc";
  const original = webDoc ? base?.webTextSha256 ?? base?.sha256 : base?.sha256;
  if (original !== (webDoc ? local?.webTextSha256 ?? local?.sha256 : local?.sha256)) stale();
  const bytes = remote && (await readBlob(homeDir, remote.sha256));
  const target = workspaceFile(root, path, !!bytes);
  const dir = await mkdtemp(join(dirname(target), PULL_STAGING_PREFIX));
  const next = join(dir, "incoming");
  const previous = join(dir, "previous");
  let intent: PullIntent;
  try {
    await writeFile(next, bytes ?? Buffer.alloc(0), { flag: "wx", mode: 0o600 });
    if (local) {
      // A deletion may need to restore the original without replacing a racing edit.
      const probe = join(dir, "probe");
      try {
        await link(next, probe);
      } catch {
        throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Workspace requires hard-link support for safe pull.");
      }
      await unlink(probe);
    }
    workspaceFile(root, path);
    const previousId = identity(target);
    if (!!previousId !== !!local) stale();
    if (local) await verify(target, previousId!, local.sha256);
    intent = {
      path, stage: basename(dir), stageId: identity(dir, true)!, incomingId: identity(next)!,
      previousId, previousHash: local?.sha256, remote,
      remoteRoot: journal?.remoteRoot, remoteCompiler: journal?.remoteCompiler,
    };
    journal?.state.beginPullFile(journal.binding, intent);
  } catch (error) {
    // No workspace file has moved yet. Never recursively delete a staging directory.
    if (identity(next)) await unlink(next);
    await rmdir(dir);
    throw error;
  }

  try {
    if (local) await rename(target, previous);
    if (local) await verify(previous, intent.previousId!, local.sha256);
    if (bytes) await link(next, target);
  } catch (error) {
    if (await finishFile(root, intent, journal, true)) return;
    if ((error as NodeJS.ErrnoException).code === "EEXIST") stale();
    throw error;
  }
  await finishFile(root, intent, journal, false);
}

/** Check all additions before any deletions. A directory can contain unmanaged
 * files, so never remove it automatically to make room for a remote file. */
export function checkPullLayout(root: string, changes: Change[]) {
  const blocked = new Set<string>();
  for (const { status, path, local, remote } of changes) {
    if (status !== "incoming" || local || !remote) continue;
    const parts = path.split("/");
    let current = root;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const existing = lstatSync(current, { throwIfNoEntry: false });
      if (!existing) break;
      if (!existing.isDirectory() || index === parts.length - 1) {
        blocked.add(parts.slice(0, index + 1).join("/"));
        break;
      }
    }
  }
  if (blocked.size) {
    throw new OverleafMcpError("SYNC_CONFLICT", "Local paths block incoming files.", {
      details: { paths: [...blocked] },
      nextAction: "Preserve and move the conflicting files or directories, then preview again.",
    });
  }
}

/** Finish each file and its baseline before observing cancellation at the next boundary. */
export async function applyIncoming(
  homeDir: string, root: string, changes: Change[], signal?: AbortSignal, journal?: PullJournal,
) {
  const applied: string[] = [];
  const skipped: string[] = [];
  const failed: ApplyFailure[] = [];
  let cancelled = false;
  for (const change of changes) {
    const { path } = change;
    if (change.status === "incoming" && signal?.aborted) cancelled = true;
    if (change.status !== "incoming" || cancelled) {
      skipped.push(path);
      continue;
    }
    try {
      await applyFile(homeDir, root, change, journal);
      applied.push(path);
    } catch (error) {
      const code = error instanceof OverleafMcpError ? error.code : classifySystemError(error)?.code ?? "PARTIAL_WRITE";
      const recoveryPath = error instanceof OverleafMcpError && error.details?.recoveryPath;
      failed.push({ path, code, ...(typeof recoveryPath === "string" && { recoveryPath }) });
    }
  }
  return { applied, skipped, failed, cancelled, partial: failed.length > 0 || (cancelled && applied.length > 0) };
}
