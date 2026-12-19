import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, MAX_RETAINED_BUILDS } from "../src/config.js";
import {
  assertRemoteOperationAllowed,
  checkReviewPolicy,
  createIgnoreMatcher,
  parseReviewPolicy,
} from "../src/overleaf/policy.js";
import { projectKey, resolveProject, validateAlias } from "../src/overleaf/project-resolver.js";
import { StateStore } from "../src/overleaf/state-store.js";
import type { ProjectBinding } from "../src/overleaf/types.js";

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
