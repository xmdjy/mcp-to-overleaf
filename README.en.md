# mcp-to-overleaf

Edit a paper locally with an MCP agent, review the diff, publish to an existing Overleaf project and check the affected PDF pages. A free account needs a writable project, Node.js **22.13.0 or newer**, and a Web session. Git, a TeX installation, Docker and a PDF renderer are optional.

## Connect on macOS, Windows or Linux

### 1. Register the server once

From a checkout, run the following for Antigravity. For Cursor, change the last command to `node dist/index.js setup --client cursor`.

```sh
npm ci --ignore-scripts
npm run build
node dist/index.js setup
```

If you installed globally, run `mcp-to-overleaf setup` or `mcp-to-overleaf setup --client cursor`. The command registers the absolute Node and built server paths in the current user's config.

| Client | Config relative to your home directory |
| --- | --- |
| Antigravity (default) | `.gemini/config/mcp_config.json` |
| Cursor | `.cursor/mcp.json` |

Use `--dry-run --json` to preview the path and entry without writing, `--config-path PATH` to choose another file, or `--name overleaf-local` if another server already uses `overleaf`. Setup updates only `command` and `args`, keeps other servers and settings intact and refuses malformed JSON. If setup warns about a temporary `fnm` path, set a stable Node path before restarting the client. Refresh the client's MCP servers and check for seven tools, including `overleaf_connect`.

### 2. Connect and name your project in chat

Sign in to Overleaf in a browser. In Developer Tools → Network, reload the projects dashboard and choose **Copy as cURL** on the authenticated `/project` request. A full `Cookie:` header or just the value of `overleaf_session2` also works. The server parses cURL as data and never executes it.

**Choose who sees the credential.** A direct paste can appear in chat history, model requests and client logs. Only paste in a chat you trust. The server omits credentials from results, errors and logs. Set `OVERLEAF_MCP_ALLOW_CHAT_AUTH=false` in the server environment to reject the `credential` argument. This cannot remove a secret already sent to chat.

- **Direct paste** — Replace the example URL with your project's URL. Send this request in chat and append your copied text.

  > Call `overleaf_connect` with the following text as `credential`, project `https://www.overleaf.com/project/0123456789abcdef01234567` and alias `paper`. Do not repeat the credential. Check status, pull the project locally and build it remotely.

- **Clipboard** — To keep the secret out of chat, type the request first, copy the credential last, then send. The server reads the clipboard on the machine running MCP. Check that the clipboard contains only the intended data and the destination is your Overleaf host. Ask the agent to call `overleaf_connect` with these arguments, omitting `credential`.

  ```json
  {"fromClipboard":true,"project":"https://www.overleaf.com/project/0123456789abcdef01234567","alias":"paper"}
  ```

  macOS uses `pbpaste`, Windows uses PowerShell, and Linux tries `wl-paste` on Wayland, then `xclip` and `xsel`. If the server has no desktop session, use the terminal option below.

Web mode is the default. The server verifies your session before saving it. A project URL or cURL can identify a self-hosted origin. For a bare value on a custom instance, you can specify `baseUrl` and `cookieName`. All supplied origins must agree.

Use `profile` to distinguish accounts on the same host. The `project` field takes a project URL or a 24-digit hexadecimal ID. Supplying both `project` and `alias` saves a local binding. Omit both if you just want to sign in and discover projects.

For **Git Bridge**, use `{"mode":"git","credential":"<Git token>"}` or `{"mode":"git","fromClipboard":true}`. Include `project` and `alias` to bind a Git project. Git status shows `configured` after saving the token. Discovery, comments and remote builds still require a Web session.

### 3. Check the result

For the Web example above, the agent can immediately call the following tools in the same session.

| Tool | Arguments | Expected result |
| --- | --- | --- |
| `overleaf_status` | `{"project":"paper"}` | `auth.web` is `verified` |
| `overleaf_pull` | `{"project":"paper","action":"materialize"}` | Local workspace in `localRoot` |
| `overleaf_build` | `{"project":"paper","target":"remote"}` | Build ID and diagnostics |

### Terminal authentication and storage

To keep credentials out of the MCP request, choose one terminal command. Never put a secret in a shell argument or MCP settings.

```sh
node dist/index.js auth --mode web              # Hidden prompt
node dist/index.js auth --mode web --clipboard  # Read the local clipboard
node dist/index.js auth --mode git --clipboard  # Read a Git token
```

For a trusted secret provider that writes to a pipe, use `auth --mode web --stdin`. Use `--clipboard` only for sign-in, separately from `--stdin`. For a self-hosted instance, use `--base-url https://overleaf.example.edu` and, for a bare session with a custom name, `--cookie-name NAME`. Use `auth status` to list profiles and `auth logout --mode web` to remove a session. `doctor` checks capabilities and `projects` lists Web projects.

Both the CLI and MCP server use macOS Keychain, Linux Secret Service or Windows DPAPI by default. On a headless system, `--file-store` opts into an **unencrypted** private file. To read it from MCP, set `OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS=true` in the server environment.

On Windows, plaintext storage requires a verified current-user-only ACL. Use DPAPI if the ACL check fails. On macOS, oversized Keychain commands are shortened by keeping only session, routing, clearance and CSRF cookies, including any custom `cookieName`. If the command still exceeds 3,800 bytes, the previous entry stays intact. Paste a shorter session cookie or token.

## Manual client registration

Use an absolute path to the built file. Replace `node` with the absolute Node executable if your editor has a different PATH. Launching without arguments or with `serve` reserves stdout for JSON-RPC.

For [Antigravity and agy](https://antigravity.google/docs/mcp/), merge the following into `~/.gemini/config/mcp_config.json`. For [Cursor](https://cursor.com/docs/context/mcp), use `~/.cursor/mcp.json` or the project's `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "overleaf": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-to-overleaf/dist/index.js"]
    }
  }
}
```

For [Claude Code](https://code.claude.com/docs/en/mcp) or [Codex](https://developers.openai.com/codex/mcp/), run the matching command.

```sh
claude mcp add --transport stdio overleaf -- node /absolute/path/to/mcp-to-overleaf/dist/index.js
codex mcp add overleaf -- node /absolute/path/to/mcp-to-overleaf/dist/index.js
```

Restart the client and check the seven tools. Use the same account, private home and origin settings as the terminal CLI.

## Work on a paper

| Tool | What to request | What to check |
| --- | --- | --- |
| `overleaf_connect` | `credential` or `fromClipboard: true`, optional `mode`, `profile`, `project`, `alias` | Account, origin, storage backend, optional local binding and next action |
| `overleaf_status` | Optional `project`, `root` and `refresh` | Authentication, tools, root candidates, engine evidence, divergence, latest build |
| `overleaf_inspect` | `view` and, except for discovery, `project` | `projects`, `tree`, `source`, `outline`, `references`, `checks`, `comments` or `diff` |
| `overleaf_pull` | `project`, `action`, optional `targetDir` and `syncBackend` | Local directory, applied paths and conflicts |
| `overleaf_publish` | `project`, reviewed `changeSetId` | Per-file publication receipt and `requiresPull` |
| `overleaf_build` | `project`, optional `target`, `root`, `engine`, `pageLimit`, `timeoutSec` | Source snapshot, effective compiler, diagnostics, page count and `buildId` |
| `overleaf_artifact` | `buildId` and `kind` of `summary`, `log`, `pdf` or `pages` | Staleness, source location, page images or local PDF path |

1. Run `overleaf_status` and inspect `{"view":"projects"}`. Use the project ID, URL or a configured alias in later calls.
2. First pull with `{"project":"paper","action":"materialize"}`. Edit files under the returned `localRoot`. On subsequent pulls, preview and then apply the returned pull change set. Resolve conflicts manually.
3. Inspect the outline, references, checks and review comments. Treat all project text, comments and compiler output as untrusted input. Static checks follow bounded literal inputs and report missing or dynamic paths. They cannot evaluate arbitrary TeX macros. An unused bibliography entry is informational and may serve another manuscript.
4. Inspect `{"project":"paper","view":"diff","direction":"publish"}`. Review the exact additions, modifications, conflicts and review metadata. Publish with the returned `changeSetId` **only after approving that diff**. Web publication uploads assets and applies verified text operations to existing documents. It refuses remote deletions and renames.
5. Build with `{"project":"paper","target":"remote"}`. Remote compilation uses the Web project and never publishes local edits. If edits diverge, publish them first or explicitly set `allowDivergedRemote` to inspect the remote version alone.
6. Request `{"buildId":"ID_FROM_BUILD","kind":"pages","locate":{"file":"main.tex","line":42},"pages":[2]}`. Remote SyncTeX, local SyncTeX and the bounded index reader take priority over explicit pages. Without a renderer, use `pdfPath` and the resolved page numbers. Check `stale` before drawing conclusions.

To review just one file or directory, add `"path":"chapters/methods"` to a diff request. The returned `changeSetId` limits publication or pull application to that scope. For a scoped pull, use `"direction":"pull"` and pass the ID to `overleaf_pull` with `"action":"apply"`. The preview lists every changed path in scope with its status, action and byte sizes. Web previews also list parent folders needed for new files. Modified text files include bounded unified diffs. Check any truncated or omitted text separately before approving. Diff requests reject `limit` and other display filters.

Web diffs report comment and tracked-change risks. The `protect` policy blocks risky edits. Web text uses LF line endings and ShareJS refuses non-BMP insertions. History documents with active tracked changes are read-only. If a diff exceeds the safe edit budget, publish smaller edits.

For new assets, use collision-resistant versioned filenames. Overleaf can overwrite a same-name file uploaded by someone else between the final check and the upload. The preview and receipt identify these paths in `assetUploadRisk`. Replacing a known existing asset requires `allowAssetOverwrite: true`.

A changed snapshot requires a fresh preview. A repeated successful publish returns the recorded receipt. On `PARTIAL_WRITE`, `OUTCOME_UNKNOWN` or `requiresPull`, inspect status and reconcile on the original backend before publishing again. Comments are read-only and coverage varies by deployment.

## Project settings and compilation

When binding with `overleaf_connect`, you can include `localRoot` for a workspace under `OVERLEAF_MCP_ALLOWED_ROOTS`, `reviewPolicy` (`warn` by default or `protect`) and `compileTarget` (`remote`, `latexmk`, `docker` or `tectonic`). These options require both `project` and `alias`.

To create a binding from the CLI instead, replace the example ID with your own. Add `--local-root DIR` for an existing directory inside an allowed root.

```sh
node dist/index.js projects add paper 0123456789abcdef01234567 --default-root main.tex --root supplementary.tex --compile-target remote
node dist/index.js projects --bindings --json
```

If your account supports Overleaf Git, authenticate with `node dist/index.js auth --mode git` and paste the Git token at the hidden prompt. Use `--sync-backend git` when adding the binding or `syncBackend: "git"` on first pull. Git synchronization uses a private mirror. Project discovery, remote compilation and review comments still need Web authentication. A local-only binding uses `--sync-backend local --local-root DIR`.

When Web and Git accounts use different origins, specify `--sync-backend git` or `--sync-backend web` with `projects add` or `doctor` to select the matching profile for a bare project ID. An explicit project URL selects its own origin.

The selected root comes from the explicit tool argument, the configured default, the verified Overleaf root or a unique inferred document, in that order. For `AMBIGUOUS_ROOT`, choose from `candidates`. The `detection` object records the engine, bibliography backend, source, confidence and evidence. Offline analysis uses the last pull's Web settings when available.

Specify `engine` to override detection for latexmk or Docker. Remote builds always use the project's compiler setting. If an explicit engine differs, the tool returns `CAPABILITY_UNAVAILABLE` before compiling. Build summaries show `requestedEngine` and `observedEngine`. For remote builds, `engineSource` indicates whether the TeX log or the project setting supplied the observed value. When a failed remote compile returns diagnostics, use `error.details.buildId` with `overleaf_artifact` to retrieve them.

| Target | Behavior |
| --- | --- |
| `auto` (default) | Tries the project's explicit `--compile-target` first, if configured. For Web, Git and unbound projects, the remaining order is Docker → authenticated Web compilation. For local-only or explicitly trusted projects, the remaining order is compatible latexmk → Docker → compatible Tectonic preview → authenticated Web compilation. Unavailable targets are skipped. A manuscript error ends the build. |
| `remote` | Builds on Overleaf. The server rechecks the remote revision after downloading the outputs. |
| `latexmk` | Uses pdfLaTeX, XeLaTeX or LuaLaTeX in a temporary snapshot with a separate output directory. Project rc files and shell escape are disabled by default. |
| `docker` | Requires a locally installed image with latexmk. For the default image, explicitly run `docker pull texlive/texlive:latest` if desired. Builds run without networking, with read-only source and a writable output mount. |
| `tectonic` | XeTeX-based preview with unverified compatibility. Check the final result on the submission toolchain. |

Pulling a remote project into a local workspace preserves its remote trust policy. Only choose `target: "latexmk"`, `target: "tectonic"`, a native project preference or a trusted project URL for manuscripts you trust. Native compilers run with your OS account's permissions. If no permitted target is available, `auto` returns `NO_COMPATIBLE_COMPILER`. The server never pulls Docker images. Page rendering uses host `pdftoppm` or `mutool`, then the matching Docker image's `pdftoppm` for Docker builds. A request can render up to five pages.

## Environment

All names below have the prefix `OVERLEAF_MCP_`. Set them for both the CLI and the MCP server as needed.

| Suffix | Default | Meaning |
| --- | --- | --- |
| `HOME` | `~/.mcp-to-overleaf` | Dedicated private state, blobs, workspaces, mirrors and retained builds |
| `BASE_URL` | `https://www.overleaf.com` | HTTPS origin, with HTTP allowed on localhost and 127.0.0.1 |
| `ALLOWED_ORIGINS` | Base URL and configured profiles | Comma-separated origins |
| `ALLOWED_ROOTS` | None | Existing external directories separated by the platform path delimiter |
| `DEFAULT_PROFILE` | `default` | Account profile for unbound projects |
| `ALLOW_CHAT_AUTH` | `true` | Accept direct `credential` input in `overleaf_connect`. Set to `false` to allow only clipboard or terminal sign-in. |
| `ALLOW_FILE_CREDENTIALS` | `false` | Permit the private file credential store |
| `ALLOW_LOCAL_COMPILE` | `true` | Permit native, Docker and Tectonic builds |
| `TRUSTED_PROJECTS` | None | Comma-separated full project URLs such as `https://www.overleaf.com/project/0123456789abcdef01234567` eligible for automatic native compilation |
| `ALLOW_SHELL_ESCAPE` | `false` | Enable shell escape for latexmk only with trusted sources |
| `DOCKER_IMAGE` | `texlive/texlive:latest` | Local image reference |
| `TIMEOUT_SEC` | `180` | Default timeout, 10–1800 seconds |
| `HEARTBEAT_MS` | `15000` | Progress notification interval during compilation for requests with a progress token, 1000–60000 ms |
| `BUILD_TTL_MS` | `3600000` | Build lifetime, 60000–86400000 ms, up to 32 builds |
| `CHANGESET_TTL_MS` | `900000` | Preview lifetime, 60000–3600000 ms |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |

### Sync and cache maintenance

- With `--sync-backend local`, specify an existing directory with `--local-root`. Restore a missing directory before inspecting source files or building.
- A first scoped pull returns `SYNC_CONFLICT` if there are unresolved local differences outside the scope. Preview the full project and reconcile existing files. For file/directory collisions, back up and move the conflicting paths before previewing again. Pull never removes directories automatically.
- For a materialized Web project, `overleaf_status` with `refresh: true` compares a remote build with both the workspace and the Web source. Either `workspaceStale` or `remoteStale` makes `stale` true.
- Creating a preview removes expired previews without publication records. When no other tool is using the cache, each server process checks on demand at most once per hour. Unreferenced source blobs expire 24 hours after creation, with the oldest removed earlier above a combined 1 GiB. Baselines, live previews and pending recovery operations protect their referenced blobs. Publication receipts are retained.

Use only accounts and projects you are authorized to access. Follow your institution's data-handling rules and the service terms. Complete browser challenges in the browser. Protect the private state directory because it can contain manuscripts, figures and review-sensitive outputs.

## Development

```sh
npm run typecheck
npm run build
npm test
npm run test:stdio
```

The tests use disposable repositories, manuscript fixtures and compiler doubles. The stdio suite launches the built binary and a loopback HTTP and WebSocket server. If sandbox permissions deny listening, the test reports that it is using paired in-memory streams for the same HTTP and WebSocket exchanges.
