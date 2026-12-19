# `mcp-to-overleaf` Universal v1 Architecture & Implementation Specification

- **Date**: 2026-12-19
- **Co-designed by**: Gemini (Antigravity) & GPT-6.3-astra (`ultra`, via Codex MCP)
- **Reference Baseline**: `mcp-to-codex` `v0.2.0` (`9ecba80`)
- **Target Repository**: `/Users/xmdjy/cs/mcp-to-overleaf`

---

## 1. Goals, Positioning & Core Design Rule

`mcp-to-overleaf` is a lightweight, cross-platform TypeScript MCP Server (`stdio`) + administrative CLI designed for academic paper writing with AI coding agents (Antigravity / `agy` CLI, Claude Code, Codex, Cursor).

### Universal v1 Acceptance Criterion

> A researcher with a **free Overleaf account**, an existing writable project, **Node.js ≥ 22.13.0**, and an MCP-capable coding agent can register the server once, authenticate in chat, via the clipboard or in the terminal, discover and pull their paper, edit `.tex` and generate figures with the agent's native local tools, preview diffs, safely publish updates back to Overleaf, trigger Overleaf remote compilation, inspect structured LaTeX/BibTeX diagnostics, and verify affected PDF pages via SyncTeX — **without installing Git, TeX Live, Docker, Playwright, or native C++ addons**.

At the same time, researchers with **institutional Overleaf Commons / paid / Server Pro Git access** and/or **local TeX Live / Docker / Tectonic** get:
- **Private Overleaf Git mirror** with 3-way reconciliation that never touches a GitHub monorepo's `.git` history or index.
- **Multi-root compilation** (`main.tex`, `supplementary.tex`, `rebuttal.tex`) with isolated local/Docker/Tectonic/Remote targets converging into one shared diagnostics & artifact pipeline.
- **Read-only review comment inspection** for co-author / advisor feedback.

### Unifying Invariant

> **Every operation must identify which manuscript state it observes, which backend it uses, what it may modify, and how the server establishes that the operation succeeded.**

### Explicit v1 Non-Goals (Deferred)

- Continuous background bidirectional file watching or daemon processes.
- Browser automation (`playwright`/`puppeteer`), browser cookie database scraping, or CAPTCHA/WAF bypass.
- Remote project deletion, remote file deletion, and remote file rename.
- Review comment replies/resolution and Track Changes accept/reject (reserved for a future `overleaf_review` tool).
- Generic persistent background job polling tool `overleaf_job` (design execution interfaces async-ready; expose `overleaf_job` only if measured durations require it).

---

## 2. Runtime, Packaging & Directory Layout

### Runtime & Dependencies

- **Node.js**: `>=22.13.0` (uses built-in `node:sqlite` `DatabaseSync` and `node:zlib` `inflateRawSync` with `maxOutputLength`).
- **TypeScript**: `ES2022`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, ESM (`"type": "module"`).
- **Runtime dependencies** (minimal, zero native C++ addons):
  - `@modelcontextprotocol/sdk` (`^1.25.0`)
  - `zod` (`^3.24.0`)
  - `cross-spawn` (`^8.0.0`)
  - `ws` (`^8.18.0`, required so custom `Cookie` / `Origin` headers can be sent on WebSocket handshakes)
- **Dev dependencies**: `typescript`, `@types/node`, `@types/ws`, `vitest`.
- **Single binary**: `"bin": { "mcp-to-overleaf": "dist/index.js" }`.
  - No arguments (or `serve`): dynamic-imports `./stdio.js` to start silent MCP `stdio` server (strictly zero `stdout` writes outside JSON-RPC).
  - Subcommands (`setup`, `auth`, `projects`, `doctor`, `--version`, `--help`) load `./cli/index.js` for terminal administration.

### Client registration

```sh
mcp-to-overleaf setup [--client antigravity|cursor] [--name NAME] [--config-path PATH] [--dry-run] [--json]
```

On macOS, Linux and Windows, `setup` uses the current user's home directory. Antigravity (default) uses `.gemini/config/mcp_config.json` and Cursor uses `.cursor/mcp.json`. An explicit `--config-path` overrides the default. The validated server name defaults to `overleaf`.

The entry sets `command` to an absolute Node executable and `args` to the absolute path of the built `dist/index.js`. Resolve the real executable path. For a temporary `fnm_multishells` path, try the stable default alias and warn if no stable path is available.

Validate existing JSON before writing. Reject malformed JSON and non-object values for the document, `mcpServers` or the selected entry. Preserve other keys and sibling servers, create missing parent directories and atomically rename a temporary file into place. `--dry-run` prints the planned entry and destination without writing. `--json` returns machine-readable output. Never print existing settings, which may contain secrets. Reload the MCP client after registering.

### Target Module Structure

```text
mcp-to-overleaf/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── README.md
├── .gitignore
├── .github/workflows/ci.yml
├── docs/superpowers/
│   ├── specs/2026-12-19-mcp-to-overleaf-design.md
│   └── plans/2026-12-19-mcp-to-overleaf.md
├── src/
│   ├── index.ts                      # Argument dispatcher with dynamic imports
│   ├── stdio.ts                      # MCP stdio transport & signal/EOF lifecycle
│   ├── server.ts                     # createMcpOverleafServer(overrides) DI factory
│   ├── config.ts                     # Strict env validation & byte/lifecycle constants
│   ├── cli/
│   │   ├── index.ts                  # Subcommand router
│   │   ├── setup.ts                  # Antigravity and Cursor client registration
│   │   ├── auth.ts                   # Hidden prompt, stdin, clipboard, status, logout
│   │   ├── projects.ts               # projects, projects add, projects remove
│   │   └── doctor.ts                 # Local/remote environment & auth diagnostics
│   ├── overleaf/
│   │   ├── types.ts                  # ProjectIdentity, CapabilityState, Snapshots, Plans, Builds
│   │   ├── errors.ts                 # OverleafMcpError & structured OverleafErrorCode
│   │   ├── auth-service.ts           # Shared account validation, origin policy, Web verification and storage
│   │   ├── credentials.ts            # CredentialStore (macOS security, Linux secret-tool, Windows DPAPI, opt-in 0600 file)
│   │   ├── project-resolver.ts       # Alias / ID / Overleaf URL resolution + origin allowlist
│   │   ├── capabilities.ts           # Multidimensional lazy capability probing & caching
│   │   ├── policy.ts                 # ReviewPolicy (warn/protect), ignore rules, upload/delete guards
│   │   ├── snapshot.ts               # Content-addressed source snapshots & manifest hashing
│   │   ├── reconcile.ts              # 3-way diff (B/L/R) & safe staged apply
│   │   └── state-store.ts            # SQLite: bindings, baselines, locks, changeSets, publish journal, builds
│   ├── backends/
│   │   ├── local/
│   │   │   └── workspace.ts          # Local directory scan, managed workspaces, ZIP extraction
│   │   ├── git/
│   │   │   ├── auth.ts               # Ephemeral GIT_ASKPASS helper (never leaks token in URL/argv)
│   │   │   ├── client.ts             # Git subprocess wrapper (fetch, ls-remote, commit-tree, push)
│   │   │   └── sync.ts               # Private Overleaf mirror under ~/.mcp-to-overleaf/mirrors/
│   │   └── web/
│   │       ├── transport.ts          # Injected WebTransport (HTTP + WS), origin lock, byte caps, challenge detect
│   │       ├── session.ts            # Cookie normalization, CSRF bootstrap, identity verification
│   │       ├── projects.ts           # Paginated project discovery (POST /api/project + dashboard fallback)
│   │       ├── snapshot.ts           # ZIP download + project entity matching + selective joinDoc
│   │       ├── assets.ts             # Folder/doc creation & binary upload handling
│   │       ├── compile.ts            # POST /project/:id/compile, output fetch, remote SyncTeX (/sync/code)
│   │       ├── comments.ts           # Read-only review thread listing & lazy anchor enrichment
│   │       ├── client.ts             # High-level WebBackend facade composing the above
│   │       └── realtime/
│   │           ├── packets.ts        # Legacy Socket.IO / Engine.IO packet codecs
│   │           ├── connection.ts     # Handshake, polling/WS upgrade, project join, keepalive
│   │           ├── ot.ts             # Pure text diff -> sharejs-text-ot / history-ot op construction & local apply verify
│   │           └── documents.ts      # joinDoc, applyOtUpdate, ACK + otUpdateApplied correlation + readback
│   ├── latex/
│   │   ├── outline.ts                # Tolerant bounded static parser (sections, inputs, graphics, cycles)
│   │   ├── bibliography.ts           # .bib parser, citation/label cross-reference checks
│   │   ├── detector.ts               # Multi-root selection & engine detection with confidence/evidence
│   │   ├── diagnostics.ts            # Shared .log / .blg / .aux / latexmk structured parser
│   │   ├── compiler.ts               # Unified runner for remote, latexmk, docker, tectonic
│   │   ├── synctex.ts                # Remote SyncTeX + local synctex view / .synctex.gz lookup
│   │   └── artifacts.ts              # Artifact retention, staleness check, pdftoppm/mutool rendering + PDF fallback
│   ├── tools/
│   │   ├── shared.ts                 # ToolRuntimeDeps, formatting, progress notifications, error rendering
│   │   ├── connect.ts                # overleaf_connect
│   │   ├── status.ts                 # overleaf_status
│   │   ├── inspect.ts                # overleaf_inspect
│   │   ├── pull.ts                   # overleaf_pull
│   │   ├── publish.ts                # overleaf_publish
│   │   ├── build.ts                  # overleaf_build
│   │   └── artifact.ts               # overleaf_artifact
│   └── utils/
│       ├── logger.ts                 # Structured stderr JSON logger with automatic redaction
│       ├── clipboard.ts              # Bounded clipboard input for CLI and MCP
│       ├── redact.ts                 # Redact cookies, tokens, signed URLs, Authorization headers
│       ├── path-guard.ts             # Realpath containment, non-existent output parent checks, Zip-Slip guard
│       ├── zip.ts                    # Pure-TS bounded ZIP extractor built on node:zlib
│       └── process-runner.ts         # cross-spawn with sanitized env, timeout, AbortSignal, process-group kill
└── tests/
    ├── fixtures/                     # Realistic LaTeX papers & sanitized Overleaf wire fixtures
    ├── config-and-utils.test.ts
    ├── credentials-and-auth.test.ts
    ├── connect-and-setup.test.ts
    ├── zip-and-path-guard.test.ts
    ├── state-store-and-reconcile.test.ts
    ├── web-transport-and-session.test.ts
    ├── web-ot-and-publish.test.ts
    ├── web-compile-and-comments.test.ts
    ├── git-mirror.test.ts
    ├── latex-analysis-and-diagnostics.test.ts
    ├── compiler-and-artifacts.test.ts
    ├── server.test.ts
    └── stdio.mjs                     # Real end-to-end stdio MCP test
```

---

## 3. Configuration, Private State & Error Codes

### Environment Variables (`src/config.ts`)

Unset variables use defaults; explicitly set invalid values throw at startup.

| Variable | Type | Default | Valid Range / Rules |
| :--- | :--- | :--- | :--- |
| `OVERLEAF_MCP_HOME` | string | `~/.mcp-to-overleaf` | Private state root (`0700` dir, `0600` files) |
| `OVERLEAF_MCP_BASE_URL` | string | `https://www.overleaf.com` | Valid `https://` (or `http://localhost` / `127.0.0.1` for local CE/tests) |
| `OVERLEAF_MCP_ALLOWED_ORIGINS` | string | *(derived from base URL + configured profiles)* | Comma-separated origin allowlist |
| `OVERLEAF_MCP_ALLOWED_ROOTS` | string | unset | `path.delimiter`-separated existing directories for local binding / external reads |
| `OVERLEAF_MCP_ALLOW_CHAT_AUTH` | boolean | `true` | Only `true` or `false`. Controls direct `credential` input to `overleaf_connect`. Clipboard and CLI authentication remain available. |
| `OVERLEAF_MCP_ALLOW_LOCAL_COMPILE` | boolean | `true` | `true` / `false` |
| `OVERLEAF_MCP_ALLOW_SHELL_ESCAPE` | boolean | `false` | `true` / `false` (disabled by default) |
| `OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS` | boolean | `false` | `true` / `false` (explicit opt-in for `0600` file fallback) |
| `OVERLEAF_MCP_DOCKER_IMAGE` | string | `texlive/texlive:latest` | Non-empty image ref |
| `OVERLEAF_MCP_DEFAULT_PROFILE` | string | `default` | `/^[a-zA-Z0-9_-]+$/` |
| `OVERLEAF_MCP_TIMEOUT_SEC` | int | `180` | `10`–`1800` |
| `OVERLEAF_MCP_HEARTBEAT_MS` | int | `15000` | `1000`–`60000` |
| `OVERLEAF_MCP_BUILD_TTL_MS` | int | `3600000` | `60000`–`86400000` |
| `OVERLEAF_MCP_CHANGESET_TTL_MS` | int | `900000` | `60000`–`3600000` |
| `OVERLEAF_MCP_LOG_LEVEL` | string | `info` | `debug` / `info` / `warn` / `error` |

### Hard Byte & Lifecycle Constants

```ts
export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
export const MAX_ZIP_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 2000;
export const MAX_LOG_BYTES = 8 * 1024 * 1024;
export const MAX_LOG_SLICE_BYTES = 64 * 1024;
export const MAX_HTTP_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_OT_DOC_BYTES = 2 * 1024 * 1024;
export const MAX_RETAINED_BUILDS = 32;
export const MAX_RENDER_PAGES = 5;
export const MAX_RENDER_BYTES = 8 * 1024 * 1024;
export const KILL_GRACE_MS = 3000;
```

### Structured Error Codes (`src/overleaf/errors.ts`)

```ts
export type OverleafErrorCode =
  | "AUTH_REQUIRED"
  | "AUTH_EXPIRED"
  | "CHALLENGE_REQUIRED"
  | "ACCESS_DENIED"
  | "PROJECT_NOT_FOUND"
  | "AMBIGUOUS_PROJECT"
  | "AMBIGUOUS_ROOT"
  | "CAPABILITY_UNAVAILABLE"
  | "PROTOCOL_UNSUPPORTED"
  | "POLICY_DENIED"
  | "INVALID_ARGS"
  | "INVALID_PATH"
  | "PROJECT_BUSY"
  | "WORKSPACE_BUSY"
  | "STALE_BASE"
  | "LOCAL_DIVERGED"
  | "SYNC_CONFLICT"
  | "REVIEW_METADATA_AT_RISK"
  | "UNSUPPORTED_OT_FORMAT"
  | "PARTIAL_WRITE"
  | "OUTCOME_UNKNOWN"
  | "CHANGESET_EXPIRED"
  | "CHANGESET_CONSUMED"
  | "NO_COMPATIBLE_COMPILER"
  | "COMPILER_NOT_FOUND"
  | "COMPILE_TIMEOUT"
  | "ARTIFACT_EXPIRED"
  | "RATE_LIMITED"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "OUTPUT_LIMIT_EXCEEDED";
```

Every `OverleafMcpError` carries `{ code, message, retryable?, nextAction?, suggestedArgs?, details? }` and renders cleanly into both MCP `structuredContent.error` and readable text. `OUTCOME_UNKNOWN` and `PARTIAL_WRITE` ALWAYS set `retryable: false`.

---

## 4. Authentication & Credential Storage

### Credential Identity

Credentials are keyed by `(origin, mode, profile)`:
- `mode`: `"web"` | `"git"`
- `origin`: normalized URL origin (e.g. `https://www.overleaf.com`, `https://overleaf.university.edu`)
- `profile`: user-chosen profile name (default `"default"`)

### Input sources and origin policy

`mcp-to-overleaf auth [--mode web|git]` accepts a hidden interactive prompt, a trusted pipe with `--stdin` or the local clipboard with `--clipboard`. The two flags are mutually exclusive and unavailable for `auth status` or `auth logout`. Never supply credentials as CLI arguments.

`overleaf_connect` accepts either a direct paste in `credential` or an explicit `fromClipboard: true`. Missing or simultaneous sources return `INVALID_ARGS`. With `OVERLEAF_MCP_ALLOW_CHAT_AUTH=false`, direct input returns `POLICY_DENIED` and recommends the clipboard or terminal. Direct pastes can be retained by the chat client or model provider before the request reaches the server. The server must omit secrets, pasted commands and raw clipboard contents from both MCP output channels, errors and logs.

Both entry points use the same auth service. Explicit base URL, project URL and cURL origins must agree. When omitted, infer the origin from a project URL or cURL and fall back to the configured base URL. Enforce an explicit `OVERLEAF_MCP_ALLOWED_ORIGINS` before contacting the host or saving anything. A derived allowlist gains newly configured origins immediately. Validate the profile and store credentials by identity with `CredentialStore.set`. Git mode checks token syntax locally and rejects `cookieName`. A saved token means `configured`, with remote access checked during Git use.

### Clipboard reader

`readClipboard` runs in the system temporary directory by default with a 5,000 ms timeout and 256 KiB output limit per command. The server and CLI support an injected reader for tests. An empty selection returns `INVALID_ARGS`. No usable reader returns `CAPABILITY_UNAVAILABLE`.

| Platform | Reader |
| :--- | :--- |
| macOS | `/usr/bin/pbpaste` |
| Windows | Absolute PowerShell path under `%SystemRoot%\System32\WindowsPowerShell\v1.0`, with `-NoProfile -NonInteractive`, UTF-8 output and `Get-Clipboard -Raw` |
| Linux | `wl-paste --no-newline` when `WAYLAND_DISPLAY` is set, then `xclip -o -selection clipboard`, then `xsel --clipboard --output`. Resolve outside the untrusted working directory and pass only `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` and `PATH`. |

### Web Session Input Parser (3-in-1)

The shared `parseWebAuthInput` parser handles three formats without executing the input.
1. **Browser `Copy as cURL`** (POSIX/Bash/Windows syntax): extracts `-b` / `--cookie` / `-H 'cookie: ...'`, optional `User-Agent`, and infers `--base-url` origin if not explicitly passed.
2. **Full `Cookie:` header line**: strips `Cookie:` prefix and preserves session cookies (`overleaf_session2`, `overleaf.sid`, `sharelatex.sid`, `GCLB`, `cf_clearance`, etc.) while discarding empty/malformed pairs.
3. **Bare session value**: wraps as `overleaf_session2=<value>` (or configured `--cookie-name` for self-hosted CE).

Before persisting, both entry points run `verifyWebSession` against `GET /project`.
- Detects Cloudflare challenge (`cf-mitigated: challenge` header or challenge HTML markers) → fails with `CHALLENGE_REQUIRED`.
- Detects login redirect (`/login`) → fails with `AUTH_EXPIRED`.
- Extracts CSRF token and authenticated user identity (`email` / `userId` when present) and stores the verified credential.

### Cross-Platform Secret Storage (Zero Native Addons)

| Platform | Provider | Mechanism |
| :--- | :--- | :--- |
| macOS | Login Keychain | `/usr/bin/security -i` via stdin pipe (secrets NEVER in `argv`) |
| Linux desktop | Secret Service | `secret-tool store` / `lookup` / `clear` via stdin pipe |
| Windows | DPAPI CurrentUser | `powershell.exe` invoking `[System.Security.Cryptography.ProtectedData]::Protect/Unprotect` via stdin |
| Headless / explicit fallback | Restricted JSON file | `~/.mcp-to-overleaf/credentials.json` (`0600`), ONLY when `--file-store` or `OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS=true` (never silently downgrades from a working keychain) |

---

## 5. Backends & Synchronization Contracts

### 5.1 Source vs Compile Decoupling

- `SourceBackend`: `"local"` | `"git"` | `"web"`
- `CompileTarget`: `"remote"` | `"latexmk"` | `"docker"` | `"tectonic"`
- Each project binding pins **one explicit `syncBackend`** (`"web"` or `"git"` or `"local"`). Switching sync backend invalidates pending `changeSetId`s and requires fresh reconciliation.
- Dual-credential users (both Web and Git configured) can pin `syncBackend: "git"` while still using Web for project discovery, remote compilation, remote SyncTeX, and read-only review comments.

### 5.2 Private Mirror & 3-Way Reconciliation (`src/overleaf/reconcile.ts`)

- For Git projects, the Overleaf clone lives strictly at `~/.mcp-to-overleaf/mirrors/<project-key>/repo/`. **The user's own `.git` directory, branches, index, and remotes are never touched.**
- For Web projects, fetched snapshots and base blobs live under `~/.mcp-to-overleaf/blobs/<sha256>` (content-addressed) and workspace metadata in SQLite `state.sqlite`.
- Every managed path tracks:
  - `B`: last successfully reconciled base (content hash + stored base blob + backend revision metadata: `docId`/`docVersion` for Web, `gitCommit` for Git)
  - `L`: current local file content
  - `R`: latest fetched remote content
- Rules:
  - `L === R` → converged (no-op)
  - `L === B && R !== B` → incoming update
  - `R === B && L !== B` → outgoing update
  - `L !== B && R !== B && L !== R` → `conflict` (never silently overwritten)
  - No base `B` on existing non-empty local directory → `first_association_conflict` requiring explicit reconciliation
- **3-layer ignore rules**:
  1. Hard exclusions: `.git/`, `.ssh/`, `.env`, `.env.*`, `node_modules/`, `.venv/`, `__pycache__/`, `checkpoints/`, `.DS_Store`, `Thumbs.db`.
  2. Generated LaTeX outputs: `*.aux`, `*.log`, `*.blg`, `*.bcf`, `*.toc`, `*.out`, `*.fls`, `*.fdb_latexmk`, `*.synctex.gz`, `*.run.xml`, `*.nav`, `*.snm`, `*.vrb`, plus compiled root PDFs (e.g. `main.pdf`) — **never blanket-excluding `*.pdf` so `figures/*.pdf` vector assets are preserved**.
  3. Per-project `include` / `exclude` globs.
- **Candidate publish tree (Git)**: always starts from latest fetched remote tree + approved additions/modifications so unmanaged remote paths are never deleted.

### 5.3 Web Session Backend (`src/backends/web/`)

1. **Transport (`transport.ts`)**:
   - Origin-locked: refuses to follow cross-origin redirects with Cookie headers.
   - Enforces streaming byte limits (`MAX_HTTP_JSON_BYTES`, `MAX_ZIP_BYTES`, `MAX_LOG_BYTES`).
   - Classifies `cf-mitigated: challenge` → `CHALLENGE_REQUIRED`, `401`/login redirect → `AUTH_EXPIRED`, `403` → `ACCESS_DENIED`, `429` → `RATE_LIMITED` (never auto-retries mutations!).
   - Injectable `WebTransport` interface for wire-level unit & integration testing.
2. **Project Discovery (`projects.ts`)**:
   - Primary: `POST /api/project` (paginated JSON listing).
   - Fallback: authenticated `/project` dashboard metadata parser (`ol-prefetchedProjectsBlob` / JSON script tag).
   - Unrecognized HTML returns `PROTOCOL_UNSUPPORTED` (never masquerades as empty list).
   - Returns allowlisted metadata only (`projectId`, `name`, `owner`, `accessLevel`, `lastUpdated`, `archived`, `trashed`).
3. **Web Pull (`snapshot.ts`)**:
   - Joins project metadata (via Socket.IO `joinProject` or project bootstrap) to get `rootDoc_id`, `compiler`, and entity tree (`docs`, `fileRefs`, `folders`), and downloads bounded `GET /project/:id/download/zip` (capturing `X-History-Version` when present).
   - Extracts ZIP through `src/utils/zip.ts` (rejecting path traversal, absolute paths, symlinks, entry-count/byte bombs).
   - Maps paths to `docId` / `fileId`, computes SHA-256 hashes, saves base blobs, and resolves `docVersion` lazily on `joinDoc` before edits.
4. **Web OT Publish (`realtime/` + `assets.ts` + `state-store.ts`)**:
   - Durable SQLite publication journal (`publications`, `publication_ops`) written BEFORE each network mutation and updated in short local transactions AFTER verification (never holding SQLite transactions open across network calls).
   - Execution order: create folders → upload new assets → create & populate new docs → update existing editable docs → update root docs.
   - **Existing editable docs**: `joinDoc` → verify `docId`, version, content → compute minimal text diff → build OT op (`sharejs-text-ot` / `history-ot`) → verify local application reproduces target text → send `applyOtUpdate` → await transport ACK AND correlated `otUpdateApplied` confirmation → readback verify! **HTTP upload fallback is strictly prohibited for existing editable documents.**
   - **Concurrent edit handling**: if remote changed unrelated text and our edit is verified present, record `verified_with_concurrent_changes` and require subsequent pull/reconciliation.
   - **Existing binary assets**: because Overleaf's upload endpoint uses unconditional upsert (`replace=true`), v1 allows new unique-name uploads directly, recommends versioned filenames (e.g. `figures/ablation-v2.pdf`) for updates, and only allows in-place overwrite when `allowAssetOverwrite: true` is explicitly passed.
   - **Crash / failure honesty**: any failure after ≥1 verified op returns `PARTIAL_WRITE` with full per-file ledger; lost connection after transmit returns `OUTCOME_UNKNOWN` (`retryable: false`). Baseline `B` advances ONLY for `verified` operations.
5. **Remote Compilation & SyncTeX (`compile.ts`)**:
   - `POST /project/:id/compile` with `editorId` and CSRF token.
   - Preserves `RemoteBuildContext` (`projectId`, `editorId`, `remoteBuildId`, `clsiServerId`, `outputManifest`).
   - Downloads explicit `output.pdf`, `output.log`, `.blg` into `~/.mcp-to-overleaf/builds/<buildId>/` even when compilation fails.
   - Remote SyncTeX lookup via `GET /project/:id/sync/code?file=...&line=...&column=...&editorId=...&buildId=...&clsiserverid=...`.
6. **Read-only Review Comments (`comments.ts`)**:
   - Lists project comment threads via Web API and lazily enriches source anchors (bounded document joins, path filtering).
   - Reports explicit `coverage: "complete" | "partial" | "unsupported" | "forbidden"`. Stock CE returns `CAPABILITY_UNAVAILABLE`.

---

## 6. LaTeX Intelligence, Local/Docker/Tectonic Compilation & Visual Inspection

1. **Static Paper Analysis (`src/latex/outline.ts`, `bibliography.ts`, `detector.ts`)**:
   - Bounded, comment/verbatim-aware parser with cycle detection handling `\input`, `\include`, `\subfile`, `\section`/`\subsection` (and starred variants), `\label`/`\ref`/`\eqref`/`\cref`, `\cite`/`\citep`/`\citet`/`\parencite`/`\autocite`/`\nocite`, `\bibliography`/`\addbibresource`, `\includegraphics`, `\graphicspath`.
   - Multi-root support (`main.tex`, `supplementary.tex`, `rebuttal.tex`) with deterministic root precedence: explicit `root` → configured `defaultRoot` → Overleaf `rootDoc` → unambiguous inferred root → `AMBIGUOUS_ROOT`.
   - Engine detection with explicit evidence (`% !TeX program`, `fontspec`, `unicode-math`, `ctex`, `biblatex`/`backend=biber`, `\bibliographystyle`).
   - Bib checks distinguish compiler-confirmed missing citations (Error/Warning) and duplicate keys/labels (Warning) from unused `.bib` entries (Informational only — never auto-deleted).
2. **Local / Docker / Tectonic Compilation (`src/latex/compiler.ts`)**:
   - All 4 targets (`remote`, `latexmk`, `docker`, `tectonic`) produce a unified `RawBuildResult` fed into `diagnostics.ts` and `artifacts.ts`.
   - **Minimal sanitized environment**: compiler subprocesses NEVER inherit Overleaf credentials, tokens, or full `process.env` (only allowlisted `PATH`, `HOME`/`TEXMFVAR`, `LANG`/`LC_ALL`, `TMPDIR`).
   - **`latexmk`**: isolated `-outdir`, `-synctex=1`, `-recorder`, `-interaction=nonstopmode`, `-no-shell-escape` (unless `OVERLEAF_MCP_ALLOW_SHELL_ESCAPE=true`), `-norc` unless project trusted, process-group termination on timeout/cancel.
   - **`docker`**: `docker run --rm --network=none -v <snapshot>:/src:ro -v <out>:/out:rw`, never silently pulls images; checks image availability first and returns actionable instructions if absent.
   - **`tectonic`**: `--synctex --outdir <out>`; explicitly marks `purpose: "preview"` and `compatibility: "unverified"` when the project targets pdfLaTeX/LuaLaTeX.
   - **`target: "auto"`**: project default → available compatible local toolchain → configured local Docker image → compatible Tectonic preview → `remote` (when Web authenticated) → `NO_COMPATIBLE_COMPILER`. Never silently switches compilers after a genuine LaTeX source error.
3. **Structured Diagnostics (`src/latex/diagnostics.ts`)**:
   - Parses `.log`, `.blg`, `.aux`, and `latexmk` output into deduplicated structured items (`LATEX_ERROR`, `UNDEFINED_CITATION`, `UNDEFINED_REFERENCE`, `MULTIPLY_DEFINED_LABEL`, `MISSING_FILE`, `OVERFULL_HBOX`, `UNDERFULL_HBOX`, `PACKAGE_WARNING`, `BIBTEX_ERROR`), page count, and `pageLimit` check.
4. **Build Provenance, SyncTeX & Visual Artifacts (`src/latex/synctex.ts`, `artifacts.ts`)**:
   - Build identity = hash of `(sourceManifest + root + effectiveEngine + compilerVersion + target)`.
   - `overleaf_artifact` checks staleness against current workspace snapshot (`stale: true/false`).
   - Page resolution precedence: Remote SyncTeX (`/sync/code`) → local `synctex view` → lightweight `.synctex.gz` parser → explicit `pages` → PDF path fallback.
   - Page rendering: probes `pdftoppm`, `mutool`, or Docker container renderer; caps rendered pages (`maxPages <= 5`) and bytes (`MAX_RENDER_BYTES`); returns MCP `image` content blocks when rendered, and gracefully falls back to `renderFallback: "pdf_path"` with resolved page numbers and local PDF path when no renderer is installed.

---

## 7. MCP Tool Surface (7 Tools)

| Tool | Annotations (`readOnly`, `destructive`, `idempotent`, `openWorld`) | Key Parameters |
| :--- | :--- | :--- |
| `overleaf_connect` | `false`, `false`, `true`, `true` | `mode?`, `credential` or `fromClipboard: true`, `baseUrl?`, `profile?`, `cookieName?`, `project?`, `alias?`, `localRoot?`, `reviewPolicy?`, `compileTarget?` |
| `overleaf_status` | `true`, `false`, `true`, `true` | `project?`, `refresh?` |
| `overleaf_inspect` | `true`, `false`, `true`, `true` | `view` (`projects`\|`tree`\|`outline`\|`source`\|`references`\|`checks`\|`comments`\|`diff`), `project?`, `query?`, `path?`, `root?`, `startLine?`, `endLine?`, `direction?`, `status?`, `includeContext?`, `depth?`, `limit?`, `profile?` |
| `overleaf_pull` | `false`, `false`, `false`, `true` | `project`, `action?` (`preview`\|`apply`\|`materialize`), `targetDir?`, `changeSetId?`, `profile?`, `syncBackend?` |
| `overleaf_publish` | `false`, `true`, `false`, `true` | `project`, `changeSetId`, `commitMessage?`, `allowAssetOverwrite?` |
| `overleaf_build` | `false`, `false`, `false`, `true` | `project`, `target?` (`auto`\|`remote`\|`latexmk`\|`docker`\|`tectonic`), `root?`, `engine?` (`auto`\|`pdflatex`\|`xelatex`\|`lualatex`), `allowDivergedRemote?`, `timeoutSec?` |
| `overleaf_artifact` | `true`, `false`, `true`, `false` | `buildId`, `kind` (`summary`\|`log`\|`pdf`\|`pages`), `pages?`, `locate?` (`{ file, line, column? }`), `maxPages?`, `dpi?`, `logOffset?`, `logLimit?` |

All tools return both human-readable concise Markdown in `content` and structured JSON in `structuredContent`.

### `overleaf_connect` contract

Use a strict object schema. All supplied strings must be nonempty. The default mode is `web`, with `git` as the other choice. Apply the source and account checks from section 4.

- `project` accepts an Overleaf project URL or a 24-digit hexadecimal project ID. `alias` requires `project`. Together they create a local binding for the selected profile and synchronization mode. Retrying the same binding must preserve the workspace.
- `localRoot`, `reviewPolicy` and `compileTarget` require both `project` and `alias`. Check `localRoot` against `config.allowedRoots`. Review policy defaults to `warn` and also accepts `protect`. Compile targets are `remote`, `latexmk`, `docker` and `tectonic`.
- Return only `{ connected: true, mode, origin, profile, accountEmail?, storageBackend, binding?, nextAction }`. Invalidate cached authentication and project probes on connection. The next `overleaf_status` must reflect the verified Web session immediately, including when a previous probe returned `unconfigured`.

For example, after copying the dashboard request, call `overleaf_connect` with `{"fromClipboard":true,"project":"https://www.overleaf.com/project/0123456789abcdef01234567","alias":"paper"}`. Check `overleaf_status` for `paper`, then call `overleaf_pull` with `action: "materialize"` and `overleaf_build` with `target: "remote"` in the same session.

---

## 8. SQLite Coordination & Persistence (`src/overleaf/state-store.ts`)

Located at `<OVERLEAF_MCP_HOME>/state.sqlite` (`0600` on POSIX, `PRAGMA busy_timeout=1500; PRAGMA secure_delete=ON;`):
- `project_bindings`: alias, canonical origin + projectId, localRoot, workspaceId, syncBackend, reviewPolicy, defaultRoot, roots JSON, profile, include/exclude globs.
- `sync_baselines`: per-(projectKey, path) `kind`, `sha256`, `baseBlobId`, `docId`, `docVersion`, `otType`, `fileId`, `gitCommit`, `updatedAt`.
- `project_locks`: canonical `(origin, projectId)` cross-process write lock with `pid`, `owner`, `acquiredAt` (stale dead-PID recovery like `mcp-to-codex`'s `JobStore`).
- `change_sets`: immutable `changeSetId`, `projectKey`, `direction`, `transport`, `planJson`, `expiresAt`, `consumedAt`, `publicationId`.
- `publications` & `publication_ops`: durable per-file write-ahead journal (`pending` → `in_flight` → `verified` / `verified_with_concurrent_changes` / `failed` / `unknown` / `skipped`) for crash/partial-write recovery.
- `builds`: `buildId`, `projectKey`, `snapshotId`, `buildIdentityHash`, `root`, `target`, `engine`, `status`, `summaryJson`, `remoteContextJson`, `buildDir`, `expiresAt`.

Raw manuscript text and secrets are NEVER stored in SQLite rows.

---

## 9. Verification & CI Requirements

- `npm run typecheck` (`tsc --noEmit`) — 0 errors.
- `npm run build` (`tsc`) — exit 0.
- `npm test` (`vitest run`) — full unit & integration test suite using disposable local Git repos, mocked `WebTransport` HTTP/WS wire fixtures, mocked compiler/renderer stubs, and realistic LaTeX manuscript fixtures (minimal, multi-root, CJK XeLaTeX, BibTeX/Biber, missing refs, cyclic `\input`, overflowing table, duplicate labels, Zip-Slip).
- `npm run test:stdio` (`node --test tests/stdio.mjs`) — real MCP `stdio` client connecting to `dist/index.js` over a local loopback mock Overleaf HTTP+WS server exercising the full free-account lifecycle (`overleaf_status` → `overleaf_inspect(projects)` → `overleaf_pull(materialize)` → local edit → `overleaf_inspect(diff)` → `overleaf_publish` → `overleaf_build(remote)` → `overleaf_artifact(pages + locate)`), plus CLI `doctor`/`--help`/`--version` smoke tests.
- A fresh stdio client must also be able to call `overleaf_connect` with a copied cURL, project and alias, then check status, pull and build remotely without any terminal sign-in. Assert that stdout, stderr and tool responses contain no test secrets.
- GitHub Actions CI matrix across `ubuntu-latest`, `macos-latest`, `windows-latest` on Node `22.13.0` and `24`.
