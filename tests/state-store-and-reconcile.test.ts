import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadConfig,
  MAX_ASSET_BYTES,
  MAX_FILE_READ_BYTES,
  MAX_RETAINED_BUILDS,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
} from "../src/config.js";
import { ensureWorkspace, fileTree, readSource, withStagedZip, workspacePath } from "../src/backends/local/workspace.js";
import {
  assertRemoteOperationAllowed,
  checkReviewPolicy,
  createIgnoreMatcher,
  parseReviewPolicy,
} from "../src/overleaf/policy.js";
import { projectKey, resolveProject, validateAlias } from "../src/overleaf/project-resolver.js";
import { applyIncoming, reconcile } from "../src/overleaf/reconcile.js";
import { createSnapshot, readBlob, scanWorkspace, storeBlob } from "../src/overleaf/snapshot.js";
import { StateStore } from "../src/overleaf/state-store.js";
import type { ProjectBinding } from "../src/overleaf/types.js";

vi.mock(import("node:fs/promises"), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, link: vi.fn(fs.link) };
});

const projectId = "5fba97319cb7130001111111";
const origin = "https://www.overleaf.com";
const binding: ProjectBinding = {
  alias: "paper",
  origin,
  projectId,
  profile: "default",
  workspaceId: "w1",
  reviewPolicy: "protect",
  syncBackend: "web",
  defaultRoot: "main.tex",
  roots: ["main.tex", "appendix.tex"],
  include: ["**/*.tex"],
  exclude: ["draft/**"],
};

describe("project identity", () => {
  const config = loadConfig({ OVERLEAF_MCP_ALLOWED_ORIGINS: origin });
  it("canonicalizes URL, id and alias before resolving a binding", () => {
    for (const value of ["paper", projectId.toUpperCase(), `${origin}:443/project/${projectId}/?editor=1#foo`]) {
      expect(resolveProject(value, config, [binding])).toEqual({ origin, projectId, binding });
    }
    expect(projectKey({ origin: "https://WWW.overleaf.com:443", projectId: projectId.toUpperCase() })).toBe(
      projectKey(binding),
    );
    expect(resolveProject(projectId, config, [])).toEqual({ origin, projectId });
  });

  it("rejects unknown origins on URL, alias and raw id lookups", () => {
    const other = { ...binding, origin: "https://elsewhere.edu" };
    for (const value of [`${other.origin}/project/${projectId}`, "paper", projectId]) {
      expect(() => resolveProject(value, config, [other])).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
    }
  });

  it("does not guess aliases, conflate origins, or accept malformed URLs", () => {
    const other = { ...binding, alias: "thesis", origin: "https://overleaf.edu" };
    const both = { ...config, allowedOrigins: [origin, other.origin] };
    expect(() => resolveProject(projectId, both, [binding, other])).toThrow(
      expect.objectContaining({ code: "AMBIGUOUS_PROJECT" }),
    );
    expect(resolveProject(`${other.origin}/project/${projectId}`, both, [binding, other]).binding).toEqual(other);
    expect(() => resolveProject("missing", config, [])).toThrow(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
    for (const value of [
      "https://user@www.overleaf.com/project/" + projectId,
      origin + "/project/no",
      origin + "/read/" + projectId,
    ]) {
      expect(() => resolveProject(value, config, [])).toThrow();
    }
    expect(() => validateAlias(projectId)).toThrow();
  });
});

describe("project policy", () => {
  it("keeps hard exclusions even when explicitly included", () => {
    for (const name of [
      ".git/",
      ".venv/",
      ".git/config",
      ".ssh/id_rsa",
      ".env",
      ".env.local",
      ".envrc",
      "node_modules/a",
      ".venv/file",
      "__pycache__/a",
      "checkpoints/model",
      ".DS_Store",
      "Thumbs.db",
    ]) {
      expect(createIgnoreMatcher({ include: ["a/" + name] })("a/" + name)).toBe(true);
    }
  });

  it("preserves vector assets, filters generated files and applies project globs last", () => {
    const ignore = createIgnoreMatcher({ roots: ["main.tex", "supplement.tex"] });
    for (const ext of [
      "aux",
      "log",
      "blg",
      "bcf",
      "toc",
      "out",
      "fls",
      "fdb_latexmk",
      "synctex.gz",
      "run.xml",
      "nav",
      "snm",
      "vrb",
    ]) {
      expect(ignore("src/a." + ext)).toBe(true);
    }
    expect(ignore("main.pdf")).toBe(true);
    expect(ignore("supplement.pdf")).toBe(true);
    expect(ignore("figures/main.pdf")).toBe(false);
    expect(ignore("figures\\graph.pdf")).toBe(false);
    expect(ignore("main.tex")).toBe(false);
    const selected = createIgnoreMatcher({ include: ["**/*.tex", "figures/*.pdf"], exclude: ["draft/**"] });
    expect(selected("sections/main.tex")).toBe(false);
    expect(selected("draft/paper.tex")).toBe(true);
    expect(selected("references.bib")).toBe(true);
    expect(selected("figures/main.pdf")).toBe(false);
  });

  it("blocks deletion and renames and distinguishes warn from protect", () => {
    for (const action of ["delete", "rename"]) {
      expect(() => assertRemoteOperationAllowed(action)).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
    }
    expect(() => assertRemoteOperationAllowed("update")).not.toThrow();
    expect(() => parseReviewPolicy("skip")).toThrow();
    expect(checkReviewPolicy("warn", true)).toBe("REVIEW_METADATA_AT_RISK");
    expect(checkReviewPolicy("protect", false)).toBeUndefined();
    expect(() => checkReviewPolicy("protect", true)).toThrow(
      expect.objectContaining({ code: "REVIEW_METADATA_AT_RISK" }),
    );
  });

  it("applies directory globs consistently to ancestors and direct file lookups", () => {
    const ignore = createIgnoreMatcher({ include: ["**/*.tex", "figures/"], exclude: ["draft/", "figures/private"] });
    expect(ignore("draft/")).toBe(true);
    expect(ignore("draft")).toBe(true); // Not included by the file patterns
    expect(createIgnoreMatcher({ exclude: ["draft/"] })("draft")).toBe(false);
    expect(ignore("draft/nested/file.tex")).toBe(true);
    expect(ignore("sections/")).toBe(false);
    expect(ignore("sections/intro.tex")).toBe(false);
    expect(ignore("figures/plot.pdf")).toBe(false);
    expect(ignore("figures/private/plot.pdf")).toBe(true);
    expect(ignore("figures/.git/config")).toBe(true);
  });
});

describe("private state", () => {
  let homeDir: string;
  let store: StateStore;
  const open = () => new StateStore(loadConfig({ OVERLEAF_MCP_HOME: homeDir }));
  const plan = {
    projectKey: projectKey(binding),
    direction: "publish",
    transport: "web-ot",
    planJson: JSON.stringify({ files: [{ path: "main.tex", sha256: "a".repeat(64) }] }),
  } as const;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "overleaf-state-"));
    store = open();
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(homeDir, { force: true, recursive: true });
  });

  it("collects only unused blobs and expired previews while retaining publication receipts", async () => {
    const cached = (name: string) => storeBlob(homeDir, Buffer.from(name));
    const orphan = await cached("unused");
    const base = await cached("baseline");
    const live = await cached("preview");
    const pending = await cached("interrupted publication");
    const incoming = await cached("interrupted pull");
    store.beginPullFile(binding, {
      path: "pending.tex", stage: "stage", stageId: "stage-id", incomingId: "file-id",
      remote: { path: "pending.tex", kind: "doc", sha256: incoming },
    });
    const path = (hash: string) => join(homeDir, "blobs", hash);
    store.saveBaseline({ projectKey: plan.projectKey, path: "main.tex", kind: "doc",
      sha256: base, baseBlobId: base, updatedAt: Date.now() });
    const expired = store.createChangeSet(plan);
    store.addWarning(expired.changeSetId, "main.tex", "REVIEW_METADATA_AT_RISK");
    const receipt = store.createChangeSet({ ...plan, planJson: JSON.stringify({ changes: [{ localHash: pending }] }) });
    const publication = store.createPublication(receipt.changeSetId, [{ kind: "update_doc", path: "main.tex" }]);
    const other = open();
    const release = other.beginCacheUse();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2 * 86400000);
    const current = store.createChangeSet({ ...plan, planJson: JSON.stringify({ changes: [{ remoteHash: live }] }) });
    try {
      store.beginCacheUse()();
      expect(existsSync(path(orphan))).toBe(true);
      release();
      store.beginCacheUse()();
    } finally {
      other.close();
    }
    expect(existsSync(path(orphan))).toBe(false);
    expect(existsSync(path(base))).toBe(true);
    expect(existsSync(path(live))).toBe(true);
    expect(existsSync(path(pending))).toBe(true);
    expect(existsSync(path(incoming))).toBe(true);
    expect(store.getChangeSet(expired.changeSetId)).toBeUndefined();
    expect(store.listWarnings(expired.changeSetId)).toEqual([]);
    expect(store.getChangeSet(current.changeSetId)).toBeDefined();
    expect(store.getChangeSet(receipt.changeSetId)?.publicationId).toBe(publication.publicationId);
  });

  it("round trips bindings and revision metadata privately across restarts", () => {
    const baseline = {
      projectKey: plan.projectKey,
      path: "main.tex",
      kind: "doc",
      sha256: "a".repeat(64),
      baseBlobId: "a".repeat(64),
      docId: "doc1",
      docVersion: 0,
      otType: "history-ot",
      updatedAt: 123,
    } as const;
    store.saveBinding(binding);
    store.saveBaseline(baseline);
    store.close();
    store = open();
    if (process.platform !== "win32") {
      expect(statSync(homeDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(homeDir, "state.sqlite")).mode & 0o777).toBe(0o600);
    }
    expect(store.getBinding("paper")).toEqual(binding);
    expect(store.listBindings()).toEqual([binding]);
    expect(store.getBaseline(plan.projectKey, "main.tex")).toEqual(baseline);
    expect(store.listBaselines(plan.projectKey)).toEqual([baseline]);
    expect(store.getBaseline("other", "main.tex")).toBeUndefined();
    expect(store.removeBinding("paper")).toBe(true);
    expect(store.getBinding("paper")).toBeUndefined();
    expect(store.removeBinding("paper")).toBe(false);
  });

  it.skipIf(process.platform === "win32")("refuses a redirected SQLite file", () => {
    store.close();
    const path = join(homeDir, "state.sqlite");
    const target = join(homeDir, "external");
    rmSync(path);
    writeFileSync(target, "unrelated");
    symlinkSync(target, path);
    expect(open).toThrow(expect.objectContaining({ code: "POLICY_DENIED" }));
  });

  it("detects a live child process lock and reclaims the lock only after its owner dies", async () => {
    // Exercise actual SQLite and PID liveness without requiring a prebuilt dist/.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO project_locks(origin,projectId,pid,owner,acquiredAt) VALUES(?,?,?,?,?)')
        .run(process.argv[2], process.argv[3], process.pid, 'test-child', 1);
      // A competing lock acquisition must wait for the commit before checking liveness.
      process.send('held');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 100);
      process.once('message', () => process.exit(0));
    `,
        join(homeDir, "state.sqlite"),
        origin,
        projectId,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    const exit = once(child, "exit");
    try {
      const [ready] = await Promise.race([once(child, "message"), exit]);
      expect(ready).toBe("held");
      expect(() => store.acquireProjectLock(binding)).toThrow(expect.objectContaining({ code: "PROJECT_BUSY" }));
    } finally {
      if (child.connected) child.send("exit");
      await exit;
    }
    const release = store.acquireProjectLock(binding);
    const other = open();
    try {
      expect(() => other.acquireProjectLock({ origin, projectId: projectId.toUpperCase() })).toThrow();
      release();
      other.acquireProjectLock(binding);
      release(); // a stale handle cannot unlock its successor
      expect(() => store.acquireProjectLock(binding)).toThrow();
    } finally {
      other.close();
    }
    store.acquireProjectLock(binding)();
  });

  it("rejects a competing create without modifying an existing alias", () => {
    const other = open();
    try {
      store.saveBinding(binding, { createOnly: true });
      expect(() => other.saveBinding({ ...binding, syncBackend: "git" }, { createOnly: true })).toThrow(
        expect.objectContaining({ code: "INVALID_ARGS" }),
      );
      expect(store.getBinding(binding.alias)).toEqual(binding);
    } finally {
      other.close();
    }
  });

  it("invalidates old plans on a backend switch and expires unconsumed plans at the exact TTL", () => {
    store.saveBinding(binding);
    const first = store.createChangeSet(plan);
    store.saveBinding({ ...binding, syncBackend: "git" });
    expect(() => store.consumeChangeSet(first.changeSetId)).toThrow(
      expect.objectContaining({ code: "CHANGESET_EXPIRED" }),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    const next = store.createChangeSet({ ...plan, transport: "git" });
    vi.setSystemTime(Date.now() + 900_000);
    expect(() => store.consumeChangeSet(next.changeSetId)).toThrow(
      expect.objectContaining({ code: "CHANGESET_EXPIRED" }),
    );
  });

  it("prevents applying a preview after the binding's review or ignore policy changes", () => {
    store.saveBinding(binding);
    const first = store.createChangeSet(plan);
    store.saveBinding({ ...binding, exclude: ["main.tex"] });
    expect(() => store.consumeChangeSet(first.changeSetId)).toThrow(
      expect.objectContaining({ code: "CHANGESET_EXPIRED" }),
    );
  });

  it("journals pending ops and consumes a change set once, preserving an interrupted publication", () => {
    const { changeSetId } = store.createChangeSet(plan);
    const { publicationId } = store.createPublication(changeSetId, [
      { kind: "create_folder", path: "figures" },
      { kind: "update_doc", path: "main.tex" },
    ]);
    const other = open();
    try {
      expect(() => other.consumeChangeSet(changeSetId)).toThrow(
        expect.objectContaining({ code: "CHANGESET_CONSUMED" }),
      );
      expect(other.getChangeSet(changeSetId)?.publicationId).toBe(publicationId);
      expect(other.listPublicationOps(publicationId).map(op => op.status)).toEqual(["pending", "pending"]);
      store.updatePublicationOp(publicationId, 0, "in_flight");
      store.updatePublicationOp(publicationId, 0, "verified");
      store.updatePublicationOp(publicationId, 1, "in_flight");
      expect(other.getPublication(publicationId)?.status).toBe("in_flight");
      store.close();
      store = open();
      expect(store.listUnfinishedPublications(plan.projectKey)).toMatchObject([{ publicationId, status: "in_flight" }]);
      expect(store.listPublicationOps(publicationId).map(op => op.status)).toEqual(["verified", "in_flight"]);
      store.updatePublicationOp(publicationId, 1, "unknown", "OUTCOME_UNKNOWN");
      expect(other.getPublication(publicationId)?.status).toBe("partial");
      expect(() => store.updatePublicationOp(publicationId, 1, "in_flight")).toThrow();
    } finally {
      other.close();
    }
  });

  it.each(["verified", "verified_with_concurrent_changes", "unknown", "failed", "skipped"] as const)(
    "derives publication status after the final operation is %s",
    status => {
      const { changeSetId } = store.createChangeSet(plan);
      const { publicationId } = store.createPublication(changeSetId, [{ kind: "update_doc", path: "main.tex" }]);
      if (status !== "skipped") store.updatePublicationOp(publicationId, 0, "in_flight");
      store.updatePublicationOp(publicationId, 0, status);
      expect(store.getPublication(publicationId)?.status).toBe(status);
      expect(store.listUnfinishedPublications(plan.projectKey)).toHaveLength(status === "unknown" ? 1 : 0);
    },
  );

  it("rolls back consumption when a publication cannot be prepared", () => {
    const { changeSetId } = store.createChangeSet(plan);
    expect(() => store.createPublication(changeSetId, [{ kind: "update_doc", path: "../x" }])).toThrow();
    expect(store.consumeChangeSet(changeSetId).consumedAt).toBeDefined();
  });

  it("rejects a journal whose operations do not match the pinned transport", () => {
    const web = store.createChangeSet(plan);
    const git = store.createChangeSet({ ...plan, transport: "git" });
    expect(() => store.createPublication(web.changeSetId, [{ kind: "git_push", path: "main.tex" }])).toThrow();
    expect(() => store.createPublication(git.changeSetId, [{ kind: "update_doc", path: "main.tex" }])).toThrow();
    for (const preview of [web, git]) expect(store.getChangeSet(preview.changeSetId)?.consumedAt).toBeUndefined();
  });

  it("requires reconciliation if the publisher stopped between two operations", () => {
    const { changeSetId } = store.createChangeSet(plan);
    const { publicationId } = store.createPublication(changeSetId, [
      { kind: "create_doc", path: "new.tex" }, { kind: "update_doc", path: "new.tex" },
    ]);
    store.updatePublicationOp(publicationId, 0, "in_flight");
    store.updatePublicationOp(publicationId, 0, "verified");
    store.close();
    store = open();
    expect(store.getPublication(publicationId)?.status).toBe("in_flight");
    expect(store.recoveryOperations(plan.projectKey)).toMatchObject([{ publicationId, status: "pending" }]);
  });

  it("commits a verified Web op and its matching baseline atomically", () => {
    const { changeSetId } = store.createChangeSet(plan);
    const { publicationId } = store.createPublication(changeSetId, [{ kind: "update_doc", path: "main.tex" }]);
    const entry = { path: "main.tex", kind: "doc", sha256: "a".repeat(64), docId: "d", docVersion: 13 } as const;
    store.updatePublicationOp(publicationId, 0, "in_flight");
    for (const bad of ["unknown", "verified_with_concurrent_changes"] as const) {
      expect(() => store.updatePublicationOp(publicationId, 0, bad, undefined, entry)).toThrow();
    }
    expect(() => store.updatePublicationOp(publicationId, 0, "verified", undefined,
      { ...entry, path: "other.tex" })).toThrow();
    expect(store.listBaselines(plan.projectKey)).toEqual([]);
    expect(store.getPublication(publicationId)?.status).toBe("in_flight");
    store.updatePublicationOp(publicationId, 0, "verified", undefined, entry);
    store.close();
    store = open();
    expect(store.getPublication(publicationId)?.status).toBe("verified");
    expect(store.listBaselines(plan.projectKey)).toMatchObject([{ ...entry, baseBlobId: entry.sha256 }]);
  });

  it("atomically skips unsent work on interruption and keeps partial writes blocked across restarts", () => {
    const next = store.createChangeSet(plan);
    const { changeSetId } = store.createChangeSet(plan);
    const ops = ["one.tex", "two.tex", "three.tex"].map(path => ({ path, kind: "update_doc" as const }));
    const { publicationId } = store.createPublication(changeSetId, ops);
    store.updatePublicationOp(publicationId, 0, "in_flight");
    store.updatePublicationOp(publicationId, 0, "verified");
    store.updatePublicationOp(publicationId, 1, "in_flight");
    store.updatePublicationOp(publicationId, 1, "unknown", "OUTCOME_UNKNOWN");
    store.close();
    store = open();
    expect(store.getPublication(publicationId)?.status).toBe("partial");
    expect(store.listPublicationOps(publicationId).map(op => op.status)).toEqual(["verified", "unknown", "skipped"]);
    expect(store.recoveryOperations(plan.projectKey)).toMatchObject([{ path: "two.tex" }]);
    expect(() => store.createPublication(next.changeSetId, ops)).toThrow(expect.objectContaining({ code: "OUTCOME_UNKNOWN" }));
    expect(store.getChangeSet(next.changeSetId)?.consumedAt).toBeUndefined();
  });

  it("requires the complete set of pushed files to advance a verified Git publication", () => {
    const { changeSetId } = store.createChangeSet({ ...plan, transport: "git" });
    const files = ["a.tex", "b.tex"].map(path => ({ path, kind: "doc" as const, sha256: "b".repeat(64), gitCommit: "c".repeat(40) }));
    const { publicationId } = store.createPublication(changeSetId, files.map(({ path }) => ({ path, kind: "git_push" })));
    store.updateGitPublication(publicationId, "in_flight");
    expect(() => store.updateGitPublication(publicationId, "verified", files.slice(1))).toThrow();
    expect(store.listBaselines(plan.projectKey)).toEqual([]);
    expect(store.listPublicationOps(publicationId).map(op => op.status)).toEqual(["in_flight", "in_flight"]);
    store.updateGitPublication(publicationId, "verified", files);
    expect(store.listBaselines(plan.projectKey)).toMatchObject(files);
    expect(store.getPublication(publicationId)?.status).toBe("verified");
  });

  it("refuses to persist manuscript content or credentials in plan metadata", () => {
    for (const value of [{ files: [{ content: "manuscript" }] }, { cookie: "abc" }, { token: "abc" }]) {
      expect(() => store.createChangeSet({ ...plan, planJson: JSON.stringify(value) })).toThrow();
    }
  });

  it("evicts oldest builds, retaining unexpired metadata only", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i <= MAX_RETAINED_BUILDS; i++) {
      store.saveBuild({
        buildId: String(i),
        projectKey: plan.projectKey,
        snapshotId: "snap",
        buildIdentityHash: "hash",
        root: "main.tex",
        target: "remote",
        engine: "pdflatex",
        status: "success",
        summaryJson: "{}",
        buildDir: join(homeDir, "builds", String(i)),
      });
    }
    expect(store.getBuild("0")).toBeUndefined();
    expect(store.getBuild("1")?.root).toBe("main.tex");
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(store.getBuild("1")).toBeUndefined();
    expect(store.pruneBuilds()).toHaveLength(MAX_RETAINED_BUILDS);
    expect(store.pruneBuilds()).toHaveLength(0);
  });
});

describe("three-way reconciliation", () => {
  const entries = (sha?: string) =>
    sha ? [{ path: "main.tex", kind: "doc" as const, sha256: sha.repeat(64) }] : [];

  it.each([
    // B, L, R, expected classification. Absence denotes an addition/deletion.
    ["a", "a", "a", "converged"],
    ["a", "b", "b", "converged"],
    ["a", undefined, undefined, "converged"],
    ["a", "a", "b", "incoming"],
    ["a", "a", undefined, "incoming"],
    [undefined, undefined, "b", "incoming"],
    ["a", "b", "a", "outgoing"],
    ["a", undefined, "a", "outgoing"],
    [undefined, "b", undefined, "outgoing"],
    ["a", "b", "c", "conflict"],
    ["a", undefined, "b", "conflict"],
    ["a", "b", undefined, "conflict"],
    [undefined, "b", "c", "conflict"],
  ])("classifies B=%s L=%s R=%s as %s", (b, l, r, status) => {
    const local = createSnapshot("p", "local", entries(l));
    const remote = createSnapshot("p", "web", entries(r));
    expect(reconcile(entries(b), local, remote, { associated: true })).toMatchObject([{ path: "main.tex", status }]);
  });

  it("blocks first association of a nonempty directory while allowing an empty destination", () => {
    const remote = createSnapshot("p", "web", entries("a"));
    expect(reconcile([], createSnapshot("p", "local", entries("b")), remote)).toMatchObject([
      { status: "first_association_conflict" },
    ]);
    expect(reconcile([], createSnapshot("p", "local", []), remote)).toMatchObject([{ status: "incoming" }]);
  });
});

describe("managed workspaces and pull", () => {
  let home: string;
  let root: string;
  const scan = () => scanWorkspace(home, root, projectKey(binding));
  const inspect = () => scanWorkspace(home, root, projectKey(binding), {}, { storeBlobs: false });
  const write = (name: string, text: string | Buffer) => writeFileSync(join(root, name), text);

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "overleaf-workspace-"));
    root = await ensureWorkspace(home, "paper");
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("can compare local files without retaining unpublished bytes in the blob store", async () => {
    write("draft.tex", "private");
    const current = await inspect();
    expect(existsSync(join(home, "blobs"))).toBe(false);
    expect(current.snapshotId).toBe((await scan()).snapshotId);
  });

  it("classifies TikZ, BibTeX and editable build files as documents while preserving binary figures", async () => {
    for (const name of ["plot.TikZ", "thesis.latex", "refs.bibtex", ".latexmkrc", "plot.svg"]) write(name, "file");
    expect((await inspect()).entries.map(e => [e.path, e.kind])).toEqual([
      [".latexmkrc", "doc"], ["plot.TikZ", "doc"], ["plot.svg", "file"], ["refs.bibtex", "doc"], ["thesis.latex", "doc"],
    ]);
  });

  it("bounds the number of managed workspace files", async () => {
    for (let i = 0; i <= MAX_ZIP_ENTRIES; i++) write(i + ".tex", "");
    await expect(inspect()).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  }, 15_000);

  it("bounds total workspace bytes even across individual files within the asset limit", async () => {
    for (let i = 0; i <= MAX_ZIP_UNCOMPRESSED_BYTES / MAX_ASSET_BYTES; i++) {
      write(i + ".pdf", "");
      truncateSync(join(root, i + ".pdf"), MAX_ASSET_BYTES);
    }
    await expect(inspect()).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  });

  it("leaves originals in place on filesystems that cannot install or restore without clobbering", async () => {
    write("main.tex", "original");
    write("deleted.tex", "original");
    const base = await inspect();
    const sha256 = await storeBlob(home, Buffer.from("replacement"));
    const remote = createSnapshot(projectKey(binding), "web", [{ path: "main.tex", kind: "doc", sha256 }]);
    const unsupported = Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
    const links = vi.mocked(link).mockRejectedValue(unsupported);
    try {
      const result = await applyIncoming(home, root, reconcile(base.entries, base, remote));
      expect(result.applied).toEqual([]);
      expect(result.failed).toEqual([
        { path: "deleted.tex", code: "CAPABILITY_UNAVAILABLE" },
        { path: "main.tex", code: "CAPABILITY_UNAVAILABLE" },
      ]);
      expect(readdirSync(root).sort()).toEqual(["deleted.tex", "main.tex"]);
      for (const name of ["main.tex", "deleted.tex"]) expect(readFileSync(join(root, name), "utf8")).toBe("original");
    } finally {
      links.mockRestore();
    }
  });

  it("tracks only managed inputs and keeps the same snapshot identity across backends", async () => {
    expect(root).toBe(join(home, "workspaces", "paper", "source"));
    for (const dir of ["figures", "draft", ".git"]) mkdirSync(join(root, dir));
    for (const file of ["main.pdf", "appendix.pdf", "main.aux", ".git/config", ".env", "draft/idea.tex", "refs.bib"])
      write(file, "untracked");
    write("main.tex", "abc");
    write("figures/plot.pdf", "%PDF");
    const policy = { ...binding, include: ["**/*.tex", "**/*.pdf"] };
    const current = () => scanWorkspace(home, root, "p", policy);
    const first = await current();
    expect(first.entries).toMatchObject([
      { path: "figures/plot.pdf", size: 4, kind: "file" },
      { path: "main.tex", size: 3, kind: "doc", sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
    ]);
    const remote = createSnapshot("p", "web", [...first.entries].reverse());
    expect(remote.manifestHash).toBe(first.manifestHash);
    expect(remote.snapshotId).toBe(first.snapshotId);
    expect(fileTree(first, { depth: 1 }).map(e => e.path)).toEqual(["main.tex"]);
    expect(fileTree(first, { path: "figures" }).map(e => e.path)).toEqual(["figures/plot.pdf"]);
    write("main.pdf", "new output");
    expect((await current()).snapshotId).toBe(first.snapshotId);
    write("main.tex", "ABC");
    expect((await current()).snapshotId).not.toBe(first.snapshotId);
    expect((await readBlob(home, first.entries[1].sha256)).toString()).toBe("abc");
    if (process.platform !== "win32") {
      for (const path of [root, join(home, "blobs")]) expect(statSync(path).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, "blobs", first.entries[1].sha256)).mode & 0o777).toBe(0o600);
    }
  });

  it("rejects redirected paths, unsafe workspace IDs and corrupted blobs", async () => {
    expect(() => workspacePath(home, "../other")).toThrow();
    symlinkSync(root, join(home, "workspaces", "other"), "junction");
    await expect(ensureWorkspace(home, "other")).rejects.toThrow();
    symlinkSync(home, join(root, "redirect"), "junction");
    await expect(scan()).rejects.toThrow();
    await expect(readSource(root, "redirect/secret")).rejects.toThrow();
    const id = await storeBlob(home, Buffer.from("original"));
    writeFileSync(join(home, "blobs", id), "corrupt");
    await expect(readBlob(home, id)).rejects.toThrow();
    await expect(readBlob(home, "../secret")).rejects.toThrow();
  });

  it("allows bounded UTF-8 lines only, enforcing the workspace ignore policy", async () => {
    write("main.tex", "one\r\n論文\r\nthree");
    expect(await readSource(root, "main.tex", { startLine: 2, endLine: 2 })).toMatchObject({
      text: "論文", totalLines: 3, startLine: 2, endLine: 2,
    });
    await expect(readSource(root, "main.tex", { startLine: 2, endLine: 1 })).rejects.toMatchObject({ code: "INVALID_ARGS" });
    write(".env", "secret");
    await expect(readSource(root, ".env")).rejects.toMatchObject({ code: "POLICY_DENIED" });
    await expect(readSource(root, "main.tex", { exclude: ["*.tex"] })).rejects.toMatchObject({ code: "POLICY_DENIED" });
    mkdirSync(join(root, "draft"));
    write("draft/main.tex", "private draft");
    await expect(readSource(root, "draft/main.tex", { exclude: ["draft"] })).rejects.toMatchObject({
      code: "POLICY_DENIED",
    });
    await expect(readSource(join(root, "missing"), "main.tex")).rejects.toMatchObject({ code: "INVALID_PATH" });
    write("binary.tex", Buffer.from([0xff, 0xff]));
    await expect(readSource(root, "binary.tex")).rejects.toMatchObject({ code: "INVALID_ARGS" });
    write("huge.tex", Buffer.alloc(MAX_FILE_READ_BYTES + 1));
    await expect(readSource(root, "huge.tex")).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
  });

  it("checks archive validity before staging and cleans up after an interrupted import", async () => {
    await expect(withStagedZip(home, Buffer.alloc(1), async () => true)).rejects.toMatchObject({
      code: "PROTOCOL_UNSUPPORTED",
    });
    const emptyArchive = Buffer.alloc(22);
    emptyArchive.writeUInt32LE(0x06054b50);
    let staging = "";
    await expect(withStagedZip(home, emptyArchive, async dir => {
      staging = dir;
      expect(existsSync(dir)).toBe(true);
      throw new Error("interrupted");
    })).rejects.toThrow("interrupted");
    expect(staging).toBeTruthy();
    expect(existsSync(staging)).toBe(false);
  });

  it("applies clean edits, additions and deletions but preserves local edits, even after the scan", async () => {
    for (const name of ["base", "conflict", "edited", "late", "removed"]) write(name, "base");
    const base = await scan();
    write("conflict", "ours");
    write("edited", "ours");
    const local = await scan();
    const sha256 = await storeBlob(home, Buffer.from("theirs"));
    const remote = createSnapshot(projectKey(binding), "web", [
      ...["base", "conflict", "late", "new/doc"].map(path => ({ path, sha256, kind: "doc" as const })),
      base.entries.find(e => e.path === "edited")!,
    ]);
    const changes = reconcile(base.entries, local, remote);
    write("late", "last minute");
    const result = await applyIncoming(home, root, changes);
    expect(result).toMatchObject({
      applied: ["base", "new/doc", "removed"],
      skipped: ["conflict", "edited"],
      failed: [{ path: "late", code: "STALE_BASE" }],
      partial: true,
    });
    for (const name of ["base", "new/doc"]) expect(readFileSync(join(root, name), "utf8")).toBe("theirs");
    for (const name of ["conflict", "edited"]) expect(readFileSync(join(root, name), "utf8")).toBe("ours");
    expect(readFileSync(join(root, "late"), "utf8")).toBe("last minute");
    expect(readdirSync(root).sort()).toEqual(["base", "conflict", "edited", "late", "new"]);
  });

  it("does not follow symlinks or replace files created after the scan", async () => {
    const sha256 = await storeBlob(home, Buffer.from("unsafe overwrite"));
    const remote = createSnapshot(projectKey(binding), "web", [
      { path: "link/escape", sha256, kind: "file" },
      { path: "note.tex", sha256, kind: "doc" },
    ]);
    const changes = reconcile([], await scan(), remote);
    write("note.tex", "last minute");
    symlinkSync(home, join(root, "link"), "junction");
    const result = await applyIncoming(home, root, changes);
    expect(result.applied).toEqual([]);
    expect(result.failed.map(f => f.path)).toEqual(["link/escape", "note.tex"]);
    expect(existsSync(join(home, "escape"))).toBe(false);
    expect(readFileSync(join(root, "note.tex"), "utf8")).toBe("last minute");
  });

  it("retains a file edited before deletion and never includes displaced files from interrupted pulls", async () => {
    write("note.tex", "before");
    const base = await scan();
    const changes = reconcile(base.entries, base, createSnapshot(projectKey(binding), "web", []));
    write("note.tex", "after!");
    const result = await applyIncoming(home, root, changes);
    expect(result.failed).toEqual([{ path: "note.tex", code: "STALE_BASE" }]);
    expect(readFileSync(join(root, "note.tex"), "utf8")).toBe("after!");
    mkdirSync(join(root, ".mcp-to-overleaf-pull-A4fJ89"));
    write(".mcp-to-overleaf-pull-A4fJ89/previous", "recover separately");
    expect((await scan()).entries.map(entry => entry.path)).toEqual(["note.tex"]);
  });
});
