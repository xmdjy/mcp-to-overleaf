# <img src="assets/icon.svg" width="48" height="48" align="absmiddle" alt=""> mcp-to-overleaf

Ask your AI assistant to pull an Overleaf paper, edit LaTeX, show the diff and publish after your approval. Works with a free account.

[中文](README.md) · [Advanced configuration](docs/guide.en.md)

## 1. Install

You need Node.js 22.13+ and Git. Overleaf can compile the paper without a local TeX installation.

```sh
git clone https://github.com/xmdjy/mcp-to-overleaf.git
cd mcp-to-overleaf
npm ci
npm link --ignore-scripts
```

Keep this directory in place. The linked command runs from here.

Run the command for your client, then restart it.

| Client | Registration command |
| --- | --- |
| Codex | `codex mcp add overleaf -- mcp-to-overleaf` |
| Claude Code | `claude mcp add --transport stdio overleaf -- mcp-to-overleaf` |
| Cursor | `mcp-to-overleaf setup --client cursor` |
| Antigravity | `mcp-to-overleaf setup` |

## 2. Sign in and name your paper

```sh
mcp-to-overleaf auth --mode web
```

Sign in to Overleaf in your browser. Open **Network** in the developer tools and reload the projects page.
Right-click the `/project` request, choose **Copy as cURL** and paste it at the hidden terminal prompt. **Keep credentials out of chat.**

Replace the URL below with your project link. Run this once to name it `paper`.

```sh
mcp-to-overleaf projects add paper https://www.overleaf.com/project/0123456789abcdef01234567
```

## 3. Ask your assistant

> Pull paper into a local workspace for the first time. Show me its path and check for missing references.

> Polish the abstract. Keep the equations and citations intact. Show me the diff before publishing.

> I approve this diff. Publish it to Overleaf, compile remotely and check the first page of the PDF.

Sign in again if your session expires. For connection issues, run `mcp-to-overleaf doctor`.
