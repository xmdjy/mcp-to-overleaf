import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { MAX_RETAINED_BUILDS, type Config } from "../config.js";
import { pathsOverlap, validateProjectRelativePath } from "../utils/path-guard.js";
import { redact } from "../utils/redact.js";
import { OverleafMcpError, type OverleafErrorCode } from "./errors.js";
import { validateProfile } from "./identity.js";
import { parseReviewPolicy } from "./policy.js";
import { ensurePrivateHome } from "./profiles.js";
import { canonicalIdentity, projectKey, validateAlias } from "./project-resolver.js";
import type {
  BuildRecord,
  ChangeSetRecord,
  ProjectBinding,
  ProjectIdentity,
  PublicationOpRecord,
  PublicationRecord,
  PublicationStatus,
  SourceEntry,
  SyncBaseline,
} from "./types.js";

const CACHE_COLLECTION_INTERVAL_MS = 60 * 60 * 1000;
const UNUSED_BLOB_TTL_MS = 24 * CACHE_COLLECTION_INTERVAL_MS;
const UNUSED_BLOB_BUDGET = 1024 ** 3;

const schema = `
  PRAGMA busy_timeout=1500;
  PRAGMA secure_delete=ON;
  PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS project_bindings (
    alias TEXT PRIMARY KEY, origin TEXT NOT NULL, projectId TEXT NOT NULL, localRoot TEXT,
    workspaceId TEXT NOT NULL, syncBackend TEXT NOT NULL CHECK(syncBackend IN ('web','local','git')),
    reviewPolicy TEXT NOT NULL, defaultRoot TEXT, roots TEXT NOT NULL, profile TEXT NOT NULL,
    include TEXT NOT NULL, exclude TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS sync_baselines (
    projectKey TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, sha256 TEXT NOT NULL,
    baseBlobId TEXT NOT NULL, docId TEXT, docVersion INTEGER, otType TEXT,
    fileId TEXT, gitCommit TEXT, updatedAt INTEGER NOT NULL, PRIMARY KEY(projectKey, path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workspace_sync (
    projectKey TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, remoteRoot TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pull_intents (
    projectKey TEXT NOT NULL, workspaceId TEXT NOT NULL, alias TEXT NOT NULL, localRoot TEXT,
    path TEXT NOT NULL, stage TEXT NOT NULL,
    stageId TEXT NOT NULL, incomingId TEXT NOT NULL, previousId TEXT, previousHash TEXT,
    entryJson TEXT, remoteRoot TEXT, remoteCompiler TEXT, PRIMARY KEY(projectKey, path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_locks (
    origin TEXT NOT NULL, projectId TEXT NOT NULL, pid INTEGER NOT NULL,
    owner TEXT NOT NULL UNIQUE, acquiredAt INTEGER NOT NULL, PRIMARY KEY(origin, projectId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS cache_users (
    owner TEXT PRIMARY KEY, pid INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS change_sets (
    changeSetId TEXT PRIMARY KEY, projectKey TEXT NOT NULL, direction TEXT NOT NULL,
    transport TEXT NOT NULL, planJson TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    consumedAt INTEGER, publicationId TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS preview_expiration ON change_sets(expiresAt) WHERE publicationId IS NULL;
  CREATE TABLE IF NOT EXISTS change_set_warnings (
    changeSetId TEXT NOT NULL REFERENCES change_sets(changeSetId) ON DELETE CASCADE,
    path TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY(changeSetId, code, path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS publications (
    publicationId TEXT PRIMARY KEY, projectKey TEXT NOT NULL,
    changeSetId TEXT NOT NULL UNIQUE REFERENCES change_sets(changeSetId),
    status TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS publication_ops (
    publicationId TEXT NOT NULL REFERENCES publications(publicationId),
    opIndex INTEGER NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
    errorCode TEXT, updatedAt INTEGER NOT NULL, PRIMARY KEY(publicationId, opIndex)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS publication_reconciliations (
    publicationId TEXT PRIMARY KEY REFERENCES publications(publicationId), reconciledAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS builds (
    buildId TEXT PRIMARY KEY, projectKey TEXT NOT NULL, snapshotId TEXT NOT NULL,
    buildIdentityHash TEXT NOT NULL, root TEXT NOT NULL, target TEXT NOT NULL,
    engine TEXT NOT NULL, status TEXT NOT NULL, summaryJson TEXT NOT NULL,
    remoteContextJson TEXT, buildDir TEXT NOT NULL, expiresAt INTEGER NOT NULL
  ) STRICT;
`;

type StateConfig = Pick<Config, "homeDir" | "changeSetTtlMs" | "buildTtlMs">;
export interface PullIntent {
  path: string;
  stage: string;
  stageId: string;
  incomingId: string;
  previousId?: string;
  previousHash?: string;
  remote?: SourceEntry;
  remoteRoot?: string;
  remoteCompiler?: string;
}
type Row = Record<string, SQLOutputValue>;
type BindingRow = Omit<ProjectBinding, "roots" | "include" | "exclude"> &
  Record<"roots" | "include" | "exclude", string>;

function decodeBinding(row: BindingRow): ProjectBinding {
  return { ...row, roots: JSON.parse(row.roots), include: JSON.parse(row.include), exclude: JSON.parse(row.exclude) };
}

function decode<T>(row: Row): T {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)) as T;
}

// Plans reference blobs by hash. Contexts describe output paths, never signed
// download URLs. Keep the JSON boundary narrow even for callers outside TS.
const metadataFields = new Set([
  "files",
  "entries",
  "changes",
  "operations",
  "conflicts",
  "path",
  "scope",
  "foldersToCreate",
  "kind",
  "type",
  "action",
  "status",
  "direction",
  "transport",
  "sha256",
  "webTextSha256",
  "baseBlobId",
  "docId",
  "docVersion",
  "otType",
  "fileId",
  "gitCommit",
  "baseHash",
  "localHash",
  "remoteHash",
  "size",
  "localSize",
  "remoteSize",
  "snapshotId",
  "workspaceHash",
  "workspaceId",
  "targetDir",
  "sourceVerification",
  "localDiverged",
  "profile",
  "projectId",
  "editorId",
  "remoteBuildId",
  "clsiServerId",
  "outputManifest",
  "root",
  "engine",
  "target",
  "dockerImage",
  "syncTeXPrefix",
  "pageCount",
  "pageLimit",
  "errors",
  "warnings",
  "diagnostics",
  "code",
  "severity",
  "line",
  "column",
  "durationMs",
  "exitCode",
  "success",
]);

function metadataJson(value: string): string {
  try {
    const parsed = JSON.parse(value, (key, entry) => {
      if (key && !/^\d+$/.test(key) && !metadataFields.has(key)) throw new Error();
      if (typeof entry === "string" && (/\r|\n|:\/\//.test(entry) || entry !== redact(entry))) throw new Error();
      return entry;
    });
    if (parsed && typeof parsed === "object") return JSON.stringify(parsed);
  } catch {
    /* Never propagate a parser error containing the original input. */
  }
  throw new OverleafMcpError("INVALID_ARGS", "Expected structured metadata without document text or credentials.");
}

function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission errors do not establish that another writer has exited.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function busy() {
  return new OverleafMcpError("PROJECT_BUSY", "Another writer holds the lock.", { retryable: true });
}

function stateError(error: unknown): OverleafMcpError {
  if (error instanceof OverleafMcpError) return error;
  const code = (error as { errcode?: number }).errcode;
  if (code === 13) return new OverleafMcpError("STORAGE_FULL", "Free disk space for the state database.");
  if (code === 5 || code === 6) return busy(); // SQLITE_BUSY, SQLITE_LOCKED
  if (code && (code & 255) === 19) return new OverleafMcpError("INVALID_ARGS", "Invalid or duplicate state record.");
  return new OverleafMcpError("CAPABILITY_UNAVAILABLE", "Cannot access the private state database.");
}

function openDatabase(homeDir: string): DatabaseSync {
  ensurePrivateHome(homeDir);
  const path = join(homeDir, "state.sqlite");
  // Pre-create privately. Two starting processes may race to create this file.
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
    throw new OverleafMcpError("POLICY_DENIED", "Expected a private regular file for state.sqlite.");
  }
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec(schema);
    // Upgrade existing M1–M3 homes without resetting bindings or sync baselines.
    // Serialize column discovery and addition across simultaneous server starts.
    db.exec("BEGIN IMMEDIATE");
    if (!db.prepare("SELECT 1 FROM pragma_table_info('project_bindings') WHERE name='compileTarget'").get()) {
      db.exec("ALTER TABLE project_bindings ADD COLUMN compileTarget TEXT CHECK(compileTarget IN ('remote','latexmk','docker','tectonic'))");
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('workspace_sync') WHERE name='remoteCompiler'").get()) {
      db.exec("ALTER TABLE workspace_sync ADD COLUMN remoteCompiler TEXT");
    }
    db.exec("COMMIT");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function publicationStatus(states: PublicationStatus[]): PublicationStatus {
  if (states.includes("in_flight") || states.includes("pending")) return "in_flight";
  if (states.every(s => s === "verified")) return "verified";
  if (states.every(s => s === "verified" || s === "verified_with_concurrent_changes")) {
    return "verified_with_concurrent_changes";
  }
  if (states.includes("verified") || states.includes("verified_with_concurrent_changes")) return "partial";
  if (states.includes("unknown")) return "unknown";
  return states.includes("failed") ? "failed" : "skipped";
}

export class StateStore {
  private readonly db: DatabaseSync;
  private readonly owners = new Set<string>();
  private closed = false;
  private nextCollection = 0;

  constructor(private readonly config: StateConfig) {
    try {
      this.db = openDatabase(config.homeDir);
    } catch (error) {
      throw stateError(error);
    }
  }

  close(): void {
    if (this.closed) return;
    try {
      for (const owner of this.owners) this.release(owner);
    } finally {
      this.db.close();
      this.closed = true;
    }
  }

  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    try {
      const row = this.db.prepare(sql).get(...args);
      return row && decode<T>(row);
    } catch (error) {
      throw stateError(error);
    }
  }

  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    try {
      return this.db
        .prepare(sql)
        .all(...args)
        .map(row => decode<T>(row));
    } catch (error) {
      throw stateError(error);
    }
  }

  private run(sql: string, ...args: SQLInputValue[]) {
    try {
      return this.db.prepare(sql).run(...args).changes;
    } catch (error) {
      throw stateError(error);
    }
  }

  // Only synchronous local operations belong inside an immediate transaction.
  // A project lock survives the COMMIT, allowing network I/O outside SQLite.
  private transaction<T>(work: () => T): T {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        this.db.exec("COMMIT");
        return result;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      throw stateError(error);
    }
  }

  getBinding(alias: string): ProjectBinding | undefined {
    const row = this.one<BindingRow>("SELECT * FROM project_bindings WHERE alias=?", alias);
    return row && decodeBinding(row);
  }

  listBindings(): ProjectBinding[] {
    return this.all<BindingRow>("SELECT * FROM project_bindings ORDER BY alias").map(decodeBinding);
  }

  assertWorkspaceAvailable(binding: ProjectBinding): void {
    this.assertPullOwner(binding);
    const root = (b: ProjectBinding) => b.localRoot ?? join(this.config.homeDir, "workspaces", b.workspaceId, "source");
    for (const other of this.listBindings()) {
      if (other.alias === binding.alias) continue;
      if (pathsOverlap(root(binding), root(other))) {
        throw new OverleafMcpError("WORKSPACE_BUSY", "Another binding uses this workspace.");
      }
    }
  }

  private checkBindingLock(binding: ProjectIdentity) {
    const { origin, projectId } = canonicalIdentity(binding);
    const lock = this.one<{ pid: number; owner: string }>(
      "SELECT pid,owner FROM project_locks WHERE origin=? AND projectId=?", origin, projectId,
    );
    if (lock && !this.owners.has(lock.owner) && !isDead(lock.pid)) throw busy();
  }

  saveBinding(binding: ProjectBinding, options: { createOnly?: boolean } = {}): void {
    const { origin, projectId } = canonicalIdentity(binding);
    const { alias, localRoot, workspaceId, syncBackend, reviewPolicy, defaultRoot, roots, profile } = binding;
    this.transaction(() => {
      const previous = this.getBinding(alias);
      if (previous && options.createOnly) {
        throw new OverleafMcpError("INVALID_ARGS", "This alias is already bound.");
      }
      // A different project can target this directory while we're downloading.
      // Serialize the overlap check with the claim, including CLI-created bindings.
      this.assertWorkspaceAvailable(binding);
      this.checkBindingLock(binding);
      if (previous) this.checkBindingLock(previous);
      if (previous && !isDeepStrictEqual(previous, binding)) {
        // Even an ignore or review policy change invalidates a preview, but
        // preserve the base unless the underlying association has changed.
        const resetBase =
          projectKey(previous) !== projectKey(binding) ||
          previous.syncBackend !== syncBackend ||
          previous.workspaceId !== workspaceId ||
          previous.localRoot !== localRoot ||
          previous.profile !== profile;
        this.invalidate(previous, resetBase);
      }
      this.run(
        `INSERT OR REPLACE INTO project_bindings
        (alias,origin,projectId,localRoot,workspaceId,syncBackend,reviewPolicy,defaultRoot,roots,profile,include,exclude,compileTarget)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        validateAlias(alias),
        origin,
        projectId,
        localRoot ?? null,
        workspaceId,
        syncBackend,
        parseReviewPolicy(reviewPolicy),
        defaultRoot === undefined ? null : validateProjectRelativePath(defaultRoot),
        JSON.stringify(roots.map(root => validateProjectRelativePath(root))),
        validateProfile(profile),
        JSON.stringify(binding.include),
        JSON.stringify(binding.exclude),
        binding.compileTarget ?? null,
      );
    });
  }

  private invalidate(binding: ProjectBinding, resetBase: boolean): void {
    const key = projectKey(binding);
    if (this.pendingPull(binding).length) {
      throw new OverleafMcpError("PARTIAL_WRITE", "Recover the interrupted pull before changing the binding.", {
        nextAction: "Open the bound workspace with overleaf_status to recover the interrupted files.",
      });
    }
    const association = this.getWorkspaceSync(key);
    if (association && association.workspaceId !== binding.workspaceId) return;
    this.run("DELETE FROM change_sets WHERE projectKey=? AND consumedAt IS NULL", key);
    if (resetBase) {
      this.run("DELETE FROM sync_baselines WHERE projectKey=?", key);
      this.run("DELETE FROM workspace_sync WHERE projectKey=?", key);
    }
  }

  removeBinding(alias: string): boolean {
    return this.transaction(() => {
      const previous = this.getBinding(alias);
      if (!previous) return false;
      this.checkBindingLock(previous);
      this.invalidate(previous, true);
      this.run("DELETE FROM project_bindings WHERE alias=?", alias);
      return true;
    });
  }

  saveBaseline(record: SyncBaseline): void {
    this.run(
      `INSERT OR REPLACE INTO sync_baselines
      (projectKey,path,kind,sha256,baseBlobId,docId,docVersion,otType,fileId,gitCommit,updatedAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      record.projectKey,
      validateProjectRelativePath(record.path),
      record.kind,
      record.sha256,
      record.baseBlobId,
      record.docId ?? null,
      record.docVersion ?? null,
      record.otType ?? null,
      record.fileId ?? null,
      record.gitCommit ?? null,
      record.updatedAt,
    );
  }

  getBaseline(key: string, path: string): SyncBaseline | undefined {
    return this.one(
      "SELECT * FROM sync_baselines WHERE projectKey=? AND path=?",
      key,
      validateProjectRelativePath(path),
    );
  }

  listBaselines(key: string): SyncBaseline[] {
    return this.all("SELECT * FROM sync_baselines WHERE projectKey=? ORDER BY path", key);
  }

  // The association survives an empty remote tree, including removal of the last file.
  getWorkspaceSync(key: string): { workspaceId: string; remoteRoot?: string; remoteCompiler?: string } | undefined {
    return this.one("SELECT workspaceId,remoteRoot,remoteCompiler FROM workspace_sync WHERE projectKey=?", key);
  }

  // A first materialization can stop before workspace_sync exists. The
  // outstanding intent reserves the project for the original destination.
  private assertPullOwner(binding: ProjectBinding) {
    if (this.one(`SELECT 1 FROM pull_intents WHERE projectKey=?
        AND (workspaceId<>? OR alias<>? OR localRoot IS NOT ?) LIMIT 1`,
        projectKey(binding), binding.workspaceId, binding.alias, binding.localRoot ?? null)) {
      throw new OverleafMcpError("WORKSPACE_BUSY", "Another workspace needs pull recovery for this project.");
    }
  }

  // Persist both inode identities and hashes before any rename. The staging
  // basename is relative to the target's parent in the authorized workspace.
  beginPullFile(binding: ProjectBinding, intent: PullIntent) {
    const { path, stage, stageId, incomingId, previousId, previousHash, remote, remoteRoot, remoteCompiler } = intent;
    this.transaction(() => {
      this.assertPullOwner(binding);
      this.run(
        `INSERT INTO pull_intents
          (projectKey,workspaceId,alias,localRoot,path,stage,stageId,incomingId,previousId,previousHash,entryJson,remoteRoot,remoteCompiler)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        projectKey(binding), binding.workspaceId, binding.alias, binding.localRoot ?? null,
        validateProjectRelativePath(path), stage, stageId, incomingId, previousId ?? null, previousHash ?? null,
        remote ? metadataJson(JSON.stringify(remote)) : null, remoteRoot ?? null, remoteCompiler ?? null,
      );
    });
  }

  pendingPull(binding: ProjectBinding): PullIntent[] {
    this.assertPullOwner(binding);
    return this.all<Omit<PullIntent, "remote"> & { entryJson?: string }>(
      `SELECT path,stage,stageId,incomingId,previousId,previousHash,entryJson,remoteRoot,remoteCompiler
        FROM pull_intents WHERE projectKey=? AND workspaceId=? AND alias=? AND localRoot IS ? ORDER BY path`,
      projectKey(binding), binding.workspaceId, binding.alias, binding.localRoot ?? null,
    ).map(({ entryJson, ...row }) => ({ ...row, remote: entryJson ? JSON.parse(entryJson) : undefined }));
  }

  clearPullFile(binding: ProjectBinding, intent: PullIntent) {
    this.run(`DELETE FROM pull_intents WHERE projectKey=? AND workspaceId=? AND alias=? AND localRoot IS ?
      AND path=? AND stageId=?`,
      projectKey(binding), binding.workspaceId, binding.alias, binding.localRoot ?? null, intent.path, intent.stageId);
  }

  recordPull(
    binding: ProjectBinding, root: string | undefined, verified: SourceEntry[], removed: string[],
    reconciled: string[] = [], remoteCompiler?: string, completed?: PullIntent,
  ): void {
    const key = projectKey(binding);
    this.transaction(() => {
      this.assertPullOwner(binding);
      const current = this.getBinding(binding.alias);
      if (!current || current.workspaceId !== binding.workspaceId || current.localRoot !== binding.localRoot ||
          current.syncBackend !== binding.syncBackend || projectKey(current) !== key) {
        throw new OverleafMcpError("STALE_BASE", "The project binding changed during pull.");
      }
      this.run(
        "INSERT OR REPLACE INTO workspace_sync(projectKey,workspaceId,remoteRoot,remoteCompiler) VALUES(?,?,?,?)",
        key, binding.workspaceId, root ? validateProjectRelativePath(root) : null, remoteCompiler ?? null,
      );
      const updatedAt = Date.now();
      for (const entry of verified) {
        this.saveBaseline({ ...entry, projectKey: key, baseBlobId: entry.sha256, updatedAt });
      }
      for (const path of removed) {
        this.run("DELETE FROM sync_baselines WHERE projectKey=? AND path=?", key, validateProjectRelativePath(path));
      }
      // Preserve what was actually observed at publication time. A later pull
      // establishes a new reference point without claiming an old write succeeded.
      for (const id of new Set(reconciled)) {
        this.run(
          `INSERT INTO publication_reconciliations(publicationId,reconciledAt)
           SELECT publicationId,? FROM publications WHERE publicationId=? AND projectKey=?`,
          updatedAt, id, key,
        );
      }
      if (reconciled.length) {
        this.run("DELETE FROM change_sets WHERE projectKey=? AND direction='publish' AND consumedAt IS NULL", key);
      }
      if (completed) this.clearPullFile(binding, completed);
    });
  }

  acquireProjectLock(identity: ProjectIdentity): () => void {
    const { origin, projectId } = canonicalIdentity(identity);
    const owner = randomUUID();
    this.transaction(() => {
      const lock = this.one<{ pid: number }>(
        "SELECT pid FROM project_locks WHERE origin=? AND projectId=?",
        origin,
        projectId,
      );
      if (lock && !isDead(lock.pid)) throw busy();
      this.run(
        `INSERT OR REPLACE INTO project_locks(origin,projectId,pid,owner,acquiredAt)
        VALUES(?,?,?,?,?)`,
        origin,
        projectId,
        process.pid,
        owner,
        Date.now(),
      );
    });
    this.owners.add(owner);
    return () => this.release(owner);
  }

  private release(owner: string): void {
    if (this.owners.has(owner)) {
      this.run("DELETE FROM project_locks WHERE owner=?", owner);
      this.owners.delete(owner);
    }
  }

  // Snapshots are shared across projects. A project lock alone cannot protect
  // a reader of a blob that another project no longer references.
  beginCacheUse(): () => void {
    const owner = randomUUID();
    this.transaction(() => {
      const now = Date.now();
      if (now >= this.nextCollection) {
        const users = this.all<{ owner: string; pid: number }>("SELECT owner,pid FROM cache_users");
        for (const user of users) {
          if (isDead(user.pid)) this.run("DELETE FROM cache_users WHERE owner=?", user.owner);
        }
        if (!this.one("SELECT 1 FROM cache_users LIMIT 1")) {
          this.expirePreviews(now);
          try {
            this.collectBlobs(now);
          } catch {
            // Cache maintenance must not block access to an unrelated project.
          }
          this.nextCollection = now + CACHE_COLLECTION_INTERVAL_MS;
        }
      }
      this.run("INSERT INTO cache_users(owner,pid) VALUES(?,?)", owner, process.pid);
    });
    return () => {
      try {
        this.run("DELETE FROM cache_users WHERE owner=?", owner);
      } catch {
        // Preserve the operation result. The next process can reclaim a dead owner.
      }
    };
  }

  private expirePreviews(now: number) {
    this.run("DELETE FROM change_sets WHERE publicationId IS NULL AND expiresAt<=?", now);
  }

  private collectBlobs(now: number) {
    if (!lstatSync(this.config.homeDir, { throwIfNoEntry: false })?.isDirectory()) return;
    const dir = join(this.config.homeDir, "blobs");
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const keep = new Set(this.all<{ hash: string }>(`
      SELECT baseBlobId AS hash FROM sync_baselines
      UNION SELECT sha256 FROM sync_baselines
      UNION SELECT previousHash FROM pull_intents
      UNION SELECT json_extract(entryJson,'$.sha256') FROM pull_intents
      UNION SELECT j.value FROM change_sets c, json_tree(c.planJson) j
        WHERE j.type='text' AND length(j.value)=64 AND (c.expiresAt>? OR c.publicationId IN (
          SELECT publicationId FROM publications WHERE status IN ('pending','in_flight','partial','unknown','verified_with_concurrent_changes')
          EXCEPT SELECT publicationId FROM publication_reconciliations
        ))
    `, now).map(row => row.hash));
    // Only immutable content-addressed files are eligible. Build outputs live
    // separately. Leave temporary files, links and unexpected names untouched.
    const candidates = [];
    let bytes = 0;
    for (const hash of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}$/.test(hash) || keep.has(hash)) continue;
      const path = join(dir, hash);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) continue;
      candidates.push({ path, size: stat.size, time: stat.mtimeMs });
      bytes += stat.size;
    }
    for (const file of candidates.sort((a, b) => a.time - b.time)) {
      if (file.time > now - UNUSED_BLOB_TTL_MS && bytes <= UNUSED_BLOB_BUDGET) break;
      try {
        unlinkSync(file.path);
        bytes -= file.size;
      } catch {
        // A busy file can wait until the next collection.
      }
    }
  }

  createChangeSet(
    input: Pick<ChangeSetRecord, "projectKey" | "direction" | "transport" | "planJson">,
  ): ChangeSetRecord {
    this.expirePreviews(Date.now());
    const record = {
      changeSetId: randomUUID(),
      projectKey: input.projectKey,
      direction: input.direction,
      transport: input.transport,
      planJson: metadataJson(input.planJson),
      expiresAt: Date.now() + this.config.changeSetTtlMs,
    };
    this.run(
      `INSERT INTO change_sets(changeSetId,projectKey,direction,transport,planJson,expiresAt)
      VALUES(?,?,?,?,?,?)`,
      record.changeSetId,
      record.projectKey,
      record.direction,
      record.transport,
      record.planJson,
      record.expiresAt,
    );
    return record;
  }

  // Warnings are cumulative observations, independent of the deterministic
  // content plan. Store paths and codes only, never review contents.
  addWarning(id: string, path: string, code: "REVIEW_METADATA_AT_RISK" | "ASSET_UPLOAD_RISK"): void {
    this.run("INSERT OR IGNORE INTO change_set_warnings(changeSetId,path,code) VALUES(?,?,?)",
      id, validateProjectRelativePath(path), code);
  }

  listWarnings(id: string) {
    return this.all<{ path: string; code: string }>(
      "SELECT path,code FROM change_set_warnings WHERE changeSetId=? ORDER BY path", id);
  }

  getChangeSet(id: string): ChangeSetRecord | undefined {
    return this.one("SELECT * FROM change_sets WHERE changeSetId=?", id);
  }

  consumeChangeSet(id: string): ChangeSetRecord {
    return this.transaction(() => this.consume(id));
  }

  private consume(id: string, publicationId?: string): ChangeSetRecord {
    const plan = this.getChangeSet(id);
    const now = Date.now();
    if (plan?.consumedAt !== undefined) {
      throw new OverleafMcpError("CHANGESET_CONSUMED", "This change set has already been used.", {
        details: { publicationId: plan.publicationId },
      });
    }
    if (!plan || plan.expiresAt <= now) {
      throw new OverleafMcpError("CHANGESET_EXPIRED", "Preview the changes again before applying.");
    }
    this.run(
      "UPDATE change_sets SET consumedAt=?, publicationId=? WHERE changeSetId=?",
      now,
      publicationId ?? null,
      id,
    );
    return { ...plan, consumedAt: now, publicationId };
  }

  createPublication(changeSetId: string, ops: Pick<PublicationOpRecord, "path" | "kind">[]): PublicationRecord {
    return this.transaction(() => {
      const publicationId = randomUUID();
      const plan = this.consume(changeSetId, publicationId);
      if (plan.direction !== "publish" || !ops.length ||
          (plan.transport !== "git" && plan.transport !== "web-ot") ||
          ops.some(op => (op.kind === "git_push") !== (plan.transport === "git"))) {
        throw new OverleafMcpError("INVALID_ARGS", "Expected operations matching the publish preview's transport.");
      }
      if (this.recoveryOperations(plan.projectKey).length) {
        throw new OverleafMcpError("OUTCOME_UNKNOWN", "Reconcile the previous publication before publishing again.");
      }
      const now = Date.now();
      this.run(
        `INSERT INTO publications(publicationId,projectKey,changeSetId,status,createdAt,updatedAt)
        VALUES(?,?,?,'pending',?,?)`,
        publicationId,
        plan.projectKey,
        changeSetId,
        now,
        now,
      );
      ops.forEach((op, index) => {
        this.run(
          `INSERT INTO publication_ops(publicationId,opIndex,path,kind,status,updatedAt)
          VALUES(?,?,?,?,'pending',?)`,
          publicationId,
          index,
          validateProjectRelativePath(op.path),
          op.kind,
          now,
        );
      });
      return {
        publicationId,
        projectKey: plan.projectKey,
        changeSetId,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
    });
  }

  getPublication(id: string): PublicationRecord | undefined {
    return this.one("SELECT * FROM publications WHERE publicationId=?", id);
  }

  listUnfinishedPublications(key: string): PublicationRecord[] {
    return this.all(
      `SELECT * FROM publications WHERE projectKey=?
      AND publicationId NOT IN (SELECT publicationId FROM publication_reconciliations)
      AND status IN ('pending','in_flight','unknown','partial') ORDER BY createdAt`,
      key,
    );
  }

  recoveryOperations(key: string): PublicationOpRecord[] {
    // A partial publication may include an unknown outcome. A crash between
    // two Web writes can also leave an in-flight publication with pending work.
    return this.all(
      `SELECT o.* FROM publication_ops o JOIN publications p USING(publicationId)
       LEFT JOIN publication_reconciliations r USING(publicationId)
       WHERE p.projectKey=? AND r.publicationId IS NULL
         AND (o.status IN ('in_flight','unknown','verified_with_concurrent_changes')
              OR (p.status='in_flight' AND o.status='pending'))
       ORDER BY p.createdAt, o.opIndex`, key,
    );
  }

  listPublicationOps(id: string): PublicationOpRecord[] {
    return this.all("SELECT * FROM publication_ops WHERE publicationId=? ORDER BY opIndex", id);
  }

  updatePublicationOp(
    id: string,
    index: number,
    status: Exclude<PublicationStatus, "pending" | "partial">,
    errorCode?: OverleafErrorCode,
    entry?: SourceEntry,
  ): void {
    this.transaction(() => {
      // Unconfirmed sends must remain blocking even if a caller mislabeled a failure.
      if (status === "failed" && errorCode === "OUTCOME_UNKNOWN") status = "unknown";
      if (status === "unknown") errorCode = "OUTCOME_UNKNOWN";
      const op = this.one<PublicationOpRecord>(
        "SELECT * FROM publication_ops WHERE publicationId=? AND opIndex=?", id, index,
      );
      const expected = status === "in_flight" || status === "skipped" ? "pending" : "in_flight";
      if (op?.status !== expected || op.kind === "git_push" ||
          (entry && (status !== "verified" || entry.path !== op.path))) {
        throw new OverleafMcpError("INVALID_ARGS", "Invalid publication operation transition.");
      }
      const now = Date.now();
      if (entry) {
        const { projectKey } = this.getPublication(id)!;
        this.saveBaseline({ ...entry, projectKey, baseBlobId: entry.sha256, updatedAt: now });
      }
      this.run(
        "UPDATE publication_ops SET status=?, errorCode=?, updatedAt=? WHERE publicationId=? AND opIndex=?",
        status,
        errorCode ?? null,
        now,
        id,
        index,
      );
      if (status === "unknown" || status === "failed") {
        this.run(
          "UPDATE publication_ops SET status='skipped', updatedAt=? WHERE publicationId=? AND status='pending'",
          now, id,
        );
      }
      const states = this.all<{ status: PublicationStatus }>(
        "SELECT DISTINCT status FROM publication_ops WHERE publicationId=?", id,
      );
      this.run(
        "UPDATE publications SET status=?, updatedAt=? WHERE publicationId=?",
        publicationStatus(states.map(row => row.status)),
        now,
        id,
      );
    });
  }

  /** A single Git ref update verifies all paths together. */
  updateGitPublication(
    id: string, status: "in_flight" | "verified" | "unknown" | "failed",
    entries: SourceEntry[] = [], errorCode?: OverleafErrorCode,
  ): void {
    this.transaction(() => {
      const expected = status === "in_flight" ? "pending" : "in_flight";
      const ops = this.listPublicationOps(id);
      const paths = new Set(entries.map(e => e.path));
      const mismatch = status === "verified"
        ? entries.length !== ops.length || paths.size !== ops.length || ops.some(op => !paths.has(op.path))
        : entries.length !== 0;
      if (!ops.length || mismatch || ops.some(op => op.status !== expected || op.kind !== "git_push")) {
        throw new OverleafMcpError("INVALID_ARGS", "Invalid Git publication transition or path set.");
      }
      const now = Date.now();
      const { projectKey } = this.getPublication(id)!;
      for (const entry of entries) {
        this.saveBaseline({ ...entry, projectKey, baseBlobId: entry.sha256, updatedAt: now });
      }
      this.run("UPDATE publication_ops SET status=?,errorCode=?,updatedAt=? WHERE publicationId=?",
        status, errorCode ?? null, now, id);
      this.run("UPDATE publications SET status=?,updatedAt=? WHERE publicationId=?", status, now, id);
    });
  }

  saveBuild(input: Omit<BuildRecord, "expiresAt">): BuildRecord[] {
    return this.transaction(() => {
      this.run(
        `INSERT INTO builds(buildId,projectKey,snapshotId,buildIdentityHash,root,target,engine,status,
        summaryJson,remoteContextJson,buildDir,expiresAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        input.buildId,
        input.projectKey,
        input.snapshotId,
        input.buildIdentityHash,
        validateProjectRelativePath(input.root),
        input.target,
        input.engine,
        input.status,
        metadataJson(input.summaryJson),
        input.remoteContextJson === undefined ? null : metadataJson(input.remoteContextJson),
        input.buildDir,
        Date.now() + this.config.buildTtlMs,
      );
      return this.pruneBuilds();
    });
  }

  getBuild(id: string): BuildRecord | undefined {
    return this.one("SELECT * FROM builds WHERE buildId=? AND expiresAt>?", id, Date.now());
  }

  latestBuild(key: string): BuildRecord | undefined {
    return this.one("SELECT * FROM builds WHERE projectKey=? AND expiresAt>? ORDER BY rowid DESC LIMIT 1", key, Date.now());
  }

  // The artifact manager owns filesystem cleanup. Never recursively delete a path from a DB row.
  pruneBuilds(): BuildRecord[] {
    const now = Date.now();
    return this.all(
      `DELETE FROM builds WHERE expiresAt<=? OR rowid IN
      (SELECT rowid FROM builds WHERE expiresAt>? ORDER BY rowid DESC LIMIT -1 OFFSET ?) RETURNING *`,
      now,
      now,
      MAX_RETAINED_BUILDS,
    );
  }
}
