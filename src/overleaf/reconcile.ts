import { lstatSync } from "node:fs";
import { link, mkdtemp, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MAX_ASSET_BYTES } from "../config.js";
import { assertNoCaseCollisions } from "../utils/path-guard.js";
import { OverleafMcpError, type OverleafErrorCode } from "./errors.js";
import { createIgnoreMatcher, PULL_STAGING_PREFIX } from "./policy.js";
import { readBlob, readRegularFile, sha256, workspaceFile } from "./snapshot.js";
import type { SourceEntry, SourceSnapshot } from "./types.js";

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
  const paths = new Set([...bases.keys(), ...locals.keys(), ...remotes.keys()]);
  assertNoCaseCollisions(paths);
  return [...paths].sort().map(path => {
    const base = bases.get(path);
    const local = locals.get(path);
    const remote = remotes.get(path);
    // Matching a missing base distinguishes an addition from a deletion.
    let status: Change["status"];
    if (local?.sha256 === remote?.sha256) status = "converged";
    else if (!associated && locals.size > 0) status = "first_association_conflict";
    else if (local?.sha256 === base?.sha256) status = "incoming";
    else if (remote?.sha256 === base?.sha256 && !replacedEntity({ base, remote })) status = "outgoing";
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

async function applyFile(homeDir: string, root: string, { path, base, local, remote }: Change) {
  if (createIgnoreMatcher()(path)) throw new OverleafMcpError("POLICY_DENIED", "Cannot apply excluded files.");
  if (base?.sha256 !== local?.sha256) stale();
  const bytes = remote && (await readBlob(homeDir, remote.sha256));
  const target = workspaceFile(root, path, !!bytes);
  const dir = await mkdtemp(join(dirname(target), PULL_STAGING_PREFIX));
  const next = join(dir, "incoming");
  const previous = join(dir, "previous");
  try {
    await writeFile(next, bytes ?? Buffer.alloc(0), { flag: "wx", mode: 0o600 });
    if (local) {
      // Even a deletion may need to restore the original without replacing a racing edit.
      // Probe on the destination filesystem before moving the original out of place.
      const probe = join(dir, "probe");
      try {
        await link(next, probe);
      } catch {
        throw new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Workspace requires hard-link support for safe pull.");
      }
      await unlink(probe);
    }
    workspaceFile(root, path);
    if (!!lstatSync(target, { throwIfNoEntry: false }) !== !!local) stale();
    // Leave a late edit in place. Recheck after claiming the file by rename to catch
    // an editor that replaced it between verification and the rename.
    if (local) {
      if (sha256(await readRegularFile(target, MAX_ASSET_BYTES)) !== local.sha256) stale();
      await rename(target, previous);
    }
    try {
      if (local && sha256(await readRegularFile(previous, MAX_ASSET_BYTES)) !== local.sha256) stale();
      // link installs staged bytes atomically only if no editor has recreated the destination.
      if (bytes) await link(next, target);
    } catch (error) {
      if (local) {
        try {
          await link(previous, target);
          await unlink(previous);
        } catch {
          // The editor won the race. Never replace its file or lose the displaced version.
          throw new OverleafMcpError("PARTIAL_WRITE", "Previous version retained for recovery.", {
            details: { recoveryPath: previous },
          });
        }
      }
      if ((error as NodeJS.ErrnoException).code === "EEXIST") stale();
      throw error;
    }
    if (local) await unlink(previous);
  } finally {
    await unlink(next).catch(() => {});
    // Non-recursive so a displaced file is preserved on failed rollback.
    await rmdir(dir).catch(() => {});
  }
}

/** Attempt independent incoming paths only. The caller advances baselines for applied and converged paths. */
export async function applyIncoming(homeDir: string, root: string, changes: Change[]) {
  const applied: string[] = [];
  const skipped: string[] = [];
  const failed: ApplyFailure[] = [];
  for (const change of changes) {
    const { path } = change;
    if (change.status !== "incoming") {
      skipped.push(path);
      continue;
    }
    try {
      await applyFile(homeDir, root, change);
      applied.push(path);
    } catch (error) {
      const code = error instanceof OverleafMcpError ? error.code : "PARTIAL_WRITE";
      const recoveryPath = error instanceof OverleafMcpError && error.details?.recoveryPath;
      failed.push({ path, code, ...(typeof recoveryPath === "string" && { recoveryPath }) });
    }
  }
  return { applied, skipped, failed, partial: failed.length > 0 };
}
