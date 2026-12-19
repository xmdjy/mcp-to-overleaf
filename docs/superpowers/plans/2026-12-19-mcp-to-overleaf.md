# `mcp-to-overleaf` Universal v1 Implementation Plan

> **For agentic workers:** Implement milestone-by-milestone (M1 → M2 → M3 → M4) using TDD, strict TypeScript (`tsc --noEmit`), Vitest tests, real `stdio` integration verification, and Codex review between major boundaries.

**Goal:** Build `mcp-to-overleaf` v0.1.0 — a universal, cross-platform TypeScript MCP server (`stdio`) and terminal CLI for academic paper writing on Overleaf supporting Free accounts (Web Session + OT + Remote Compile + Remote SyncTeX + Read-only Comments), Institutional/Paid/Server Pro Git Bridge (Private Mirror + 3-way reconciliation), and local/Docker/Tectonic compilation.

**Architecture:** Clean layered TypeScript/ESM architecture modeled after `mcp-to-codex` v0.2.0 (`createMcpOverleafServer(overrides)` DI factory, strict env config, structured error codes, SQLite cross-process locks & durable publish journal, pluggable `SourceBackend` × `CompileTarget` adapters, 6 orthogonal MCP tools, and single-binary dual entrypoint).

**Tech Stack:** Node.js `>=22.13.0`, TypeScript 5.7+ (`ES2022`/`NodeNext`/`strict`), `@modelcontextprotocol/sdk`, `zod`, `cross-spawn`, `ws`, `node:sqlite`, `node:zlib`, `vitest`.

**Spec:** `docs/superpowers/specs/2026-12-19-mcp-to-overleaf-design.md`

## Global Constraints

- Node.js `>=22.13.0`, TypeScript `strict: true`, ESM (`"type": "module"`, `NodeNext`).
- Zero native C++ addons (`keytar` prohibited) and zero Playwright/Puppeteer runtime dependencies.
- `mcp-to-overleaf` (no args or `serve`) MUST NEVER write non-JSON-RPC bytes to `stdout` (dynamic import of `./stdio.js`).
- Credentials NEVER enter MCP tool arguments, CLI flags, Git URLs, compiler subprocess `env`, or logs.
- Existing editable documents in Web mode MUST NEVER silently fall back to HTTP file upload replacement.
- User's own `.git` repository MUST NEVER be modified by Git Bridge synchronization (private mirror only).
- All error paths return structured `OverleafMcpError` (`OUTCOME_UNKNOWN` and `PARTIAL_WRITE` always `retryable: false`).

## Review Focus

1. **Cross-origin redirect / Cookie leak**: A 302 redirect from Overleaf to an external CDN or auth domain must NEVER forward `Cookie` headers.
2. **OT ACK-before-error & silent disconnect**: Receiving a transport ACK followed by `otUpdateError` (or socket drop before `otUpdateApplied`) must NEVER mark the operation `verified` or auto-retry.
3. **Zip-Slip & decompression bomb**: Malicious ZIP entries (`../escape`, absolute paths, symlinks, 500MB expanded blob) must be rejected before writing outside staging.
4. **Dual-repo monorepo isolation & blanket `*.pdf` trap**: Pulling/publishing a `paper/` subdir inside a GitHub repo must leave `../.git` untouched, preserve unmanaged remote paths, ignore `main.pdf`, and include `figures/arch.pdf`.
5. **Compiler env & shell-escape isolation**: Local/Docker compilers must never inherit Overleaf tokens/cookies and must disable `-shell-escape` and project `latexmkrc` by default.

---

## Milestone 1: Foundation, CLI/Credentials, SQLite State & Web Session Connectivity

### Task 1.1: Project Scaffolding, Config, Errors, Logger, Redaction & Path Guard
**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `.github/workflows/ci.yml`
- Create: `src/config.ts`, `src/overleaf/types.ts`, `src/overleaf/errors.ts`
- Create: `src/utils/redact.ts`, `src/utils/logger.ts`, `src/utils/path-guard.ts`, `src/utils/process-runner.ts`, `src/utils/zip.ts`
- Test: `tests/config-and-utils.test.ts`, `tests/zip-and-path-guard.test.ts`

**Verification:**
- `npm install`
- `npm run typecheck`
- `npx vitest run tests/config-and-utils.test.ts tests/zip-and-path-guard.test.ts`

### Task 1.2: Credential Store, Auth Parser (3-in-1 cURL/Cookie/Token) & State Store (SQLite)
**Files:**
- Create: `src/overleaf/credentials.ts` (macOS `security -i`, Linux `secret-tool`, Windows DPAPI PowerShell, explicit `0600` file store, plus injectable test store)
- Create: `src/overleaf/project-resolver.ts` (alias / 24-hex ID / Overleaf URL + origin allowlist)
- Create: `src/overleaf/policy.ts` (`warn`/`protect`, 3-layer ignore rules, delete/rename block)
- Create: `src/overleaf/state-store.ts` (SQLite: `project_bindings`, `sync_baselines`, `project_locks`, `change_sets`, `publications`, `publication_ops`, `builds`)
- Test: `tests/credentials-and-auth.test.ts`, `tests/state-store-and-reconcile.test.ts`

**Verification:**
- `npx vitest run tests/credentials-and-auth.test.ts tests/state-store-and-reconcile.test.ts`

### Task 1.3: Native Web HTTP Transport, Session Verification & Project Discovery
**Files:**
- Create: `src/backends/web/transport.ts` (`WebTransport` interface, native `fetch` + `ws` implementation, streaming byte cap, redirect origin lock, Cloudflare `cf-mitigated: challenge` detection)
- Create: `src/backends/web/session.ts` (CSRF bootstrap, `/project` identity probe, auth state machine)
- Create: `src/backends/web/projects.ts` (`POST /api/project` paginated discovery + dashboard HTML fallback + allowlisted metadata)
- Test: `tests/web-transport-and-session.test.ts`

**Verification:**
- `npx vitest run tests/web-transport-and-session.test.ts`

### Task 1.4: Capabilities, Server Factory, Dual-Entry CLI (`index.ts`, `stdio.ts`, `cli/`) & Initial Tools (`status`, `inspect` projects)
**Files:**
- Create: `src/overleaf/capabilities.ts`
- Create: `src/tools/shared.ts`, `src/tools/status.ts`, `src/tools/inspect.ts`
- Create: `src/server.ts`, `src/stdio.ts`, `src/index.ts`
- Create: `src/cli/index.ts`, `src/cli/auth.ts`, `src/cli/projects.ts`, `src/cli/doctor.ts`
- Test: `tests/server.test.ts` (initial M1 coverage)

**Verification:**
- `npm run typecheck && npm run build && npm test`
- Commit Milestone 1.

---

## Milestone 2: Free-Account End-to-End Read, Pull, Remote Compile, SyncTeX & Review Comments

### Task 2.1: Snapshots, 3-Way Reconciliation, Local Workspace & Web Snapshot Pull
**Files:**
- Create: `src/overleaf/snapshot.ts` (content-addressed blob store + source manifest hash)
- Create: `src/overleaf/reconcile.ts` (3-way `B`/`L`/`R` diff, conflict detection, staged atomic-ish local apply)
- Create: `src/backends/local/workspace.ts` (managed workspaces, local dir scan, ZIP import)
- Create: `src/backends/web/realtime/packets.ts`, `src/backends/web/realtime/connection.ts`
- Create: `src/backends/web/snapshot.ts` (ZIP download + project metadata + selective `joinDoc`)
- Create: `src/tools/pull.ts` (`overleaf_pull`: `materialize`, `preview`, `apply`)
- Test: expand `tests/state-store-and-reconcile.test.ts`, add pull coverage in `tests/web-compile-and-comments.test.ts`

### Task 2.2: Web Remote Compilation, Remote SyncTeX, Read-Only Comments & Unified Diagnostics/Artifacts
**Files:**
- Create: `src/backends/web/compile.ts` (`POST /project/:id/compile`, `RemoteBuildContext`, bounded output download, `GET /project/:id/sync/code`)
- Create: `src/backends/web/comments.ts` (thread listing + lazy anchor enrichment + `CommentCoverage`)
- Create: `src/backends/web/client.ts` (unified `WebBackend` facade)
- Create: `src/latex/diagnostics.ts` (`.log` / `.blg` / `.aux` / `latexmk` structured parser)
- Create: `src/latex/synctex.ts` (remote SyncTeX + local `synctex` CLI + `.synctex.gz` fallback parser)
- Create: `src/latex/artifacts.ts` (build retention, staleness check, `pdftoppm`/`mutool` page rendering + PDF path fallback)
- Create: `src/latex/compiler.ts` (initial `remote` target, structured for M4 targets)
- Create: `src/tools/build.ts`, `src/tools/artifact.ts`
- Update: `src/tools/inspect.ts` (add `tree`, `source`, `comments`, `diff`), `src/server.ts`
- Test: `tests/web-compile-and-comments.test.ts`, `tests/latex-analysis-and-diagnostics.test.ts`

**Verification:**
- `npm run typecheck && npm run build && npm test`
- Commit Milestone 2.

---

## Milestone 3: Safe Web OT Publication & Private Git Mirror Coexistence

### Task 3.1: Pure OT Engine, Real-Time Document Apply & Durable Web Publication
**Files:**
- Create: `src/backends/web/realtime/ot.ts` (minimal diff → `sharejs-text-ot` / `history-ot` op construction + local verify)
- Create: `src/backends/web/realtime/documents.ts` (`joinDoc`, `applyOtUpdate`, ACK + `otUpdateApplied` correlation, readback verification, concurrent-change detection)
- Create: `src/backends/web/assets.ts` (folder creation, doc creation, binary asset upload with overwrite guard)
- Update: `src/backends/web/client.ts` (preflight + durable journaled sequential publish)
- Test: `tests/web-ot-and-publish.test.ts` (including ACK-followed-by-error, disconnect `OUTCOME_UNKNOWN`, second-file failure `PARTIAL_WRITE`, concurrent collaborator edit, unsupported OT format refusal without upload fallback, asset overwrite guard)

### Task 3.2: Private Git Bridge Mirror (`GIT_ASKPASS`) & `overleaf_publish` Tool
**Files:**
- Create: `src/backends/git/auth.ts` (ephemeral `GIT_ASKPASS` script/env, cross-platform POSIX/Windows, cleaned up immediately)
- Create: `src/backends/git/client.ts` (branch discovery `main`/`master`, fetch, tree inspection, fast-forward push)
- Create: `src/backends/git/sync.ts` (private mirror under `~/.mcp-to-overleaf/mirrors/`, remote-tree-based candidate construction, monorepo isolation)
- Create: `src/tools/publish.ts` (`overleaf_publish` supporting both `web-ot` and `git`, transport pinning, `warn`/`protect` policy, consumed `changeSetId` idempotency)
- Update: `src/tools/pull.ts`, `src/tools/inspect.ts`, `src/server.ts`
- Test: `tests/git-mirror.test.ts` (real disposable local bare Git repos simulating Overleaf remote + GitHub monorepo with `paper/` subdir + `figures/arch.pdf` + `main.pdf` + concurrent remote push `STALE_BASE` + two-process lock test)

**Verification:**
- `npm run typecheck && npm run build && npm test`
- Commit Milestone 3.

---

## Milestone 4: LaTeX Intelligence, Local/Docker/Tectonic Compilation, End-to-End `stdio` Test & Docs

### Task 4.1: LaTeX Outline, Bibliography Checks & Multi-Root Engine Detection
**Files:**
- Create: `src/latex/outline.ts` (cycle-safe `\input`/`\include`/`\subfile`, sections, `\graphicspath`, figures)
- Create: `src/latex/bibliography.ts` (`.bib` parser, citation/label cross-reference checks, unused entries as Info only)
- Create: `src/latex/detector.ts` (multi-root precedence + engine/bibliography detection with confidence & evidence)
- Create: `tests/fixtures/` (minimal-paper, multi-root-thesis, xelatex-cjk, bibtex, biblatex-biber, missing-refs, cyclic-input, overflowing-table)
- Update: `src/tools/inspect.ts` (wire `outline`, `references`, `checks`)
- Test: expand `tests/latex-analysis-and-diagnostics.test.ts`

### Task 4.2: Native `latexmk`, Isolated Docker & Optional Tectonic Compilers
**Files:**
- Update: `src/latex/compiler.ts` (add `latexmk`, `docker`, `tectonic` + `auto` target resolution with minimal sanitized env, `-no-shell-escape`, `-norc`, Docker `:ro` mount + `--network=none`, Tectonic `compatibility: "unverified"` metadata)
- Test: `tests/compiler-and-artifacts.test.ts`

### Task 4.3: Real End-to-End `stdio` Test, CLI Smoke Tests, Codex Whole-Branch Review & README
**Files:**
- Create: `tests/stdio.mjs` (real `StdioClientTransport` + loopback mock Overleaf HTTP & WebSocket server verifying complete free-account flow + clean stdout + reconnect state persistence)
- Create: `README.md` (mirroring `mcp-to-codex` README style: tool matrix, Antigravity/agy/Claude Code/Cursor install instructions, Web & Git auth guide including Copy as cURL, env var table, compliance notes, dev/test commands)
- Verification:
  - `npm run typecheck`
  - `npm run build`
  - `npm test`
  - `npm run test:stdio`
  - CLI smoke tests (`node dist/index.js --version`, `--help`, `doctor`)
  - Independent `codex_review` with `gpt-6.3-astra` (`ultra`), fixing all high/medium findings and re-verifying!
