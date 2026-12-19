# mcp-to-overleaf

> [English Documentation](./README.en.md)

一个轻量、跨平台、通用兼容的 TypeScript MCP Server（`stdio`）与终端管理 CLI，让 **Gemini（Antigravity & `agy` CLI）**、**Claude Code**、**Codex**、**Cursor** 等标准 MCP 客户端直接协作撰写、编译、视觉检查并安全发布 **Overleaf** 论文。

[快速安装与绑定账号](#快速安装与绑定账号) · 运行一次 `setup` 注册服务，之后可以在对话中调用 `overleaf_connect` 登录并绑定项目。

**免费账号开箱即用**：只需一个可写 Overleaf 项目、**Node.js ≥ 22.13.0** 和本机 Web 会话，无需强制安装 Git、TeX Live、Docker 或 PDF 渲染器；同时完整支持 **高校 Commons / 个人付费 / Server Pro Git Bridge（独立私有镜像，不污染 GitHub 混合仓库）**、**自建 Overleaf（CE / Server Pro）** 与 **本地 `latexmk` / Docker / Tectonic** 编译。

---

## 核心工具（7 个）

| 工具名 | 核心场景 | 变更边界 | MCP `readOnlyHint` |
| :--- | :--- | :---: | :---: |
| `overleaf_connect` | 在对话中粘贴凭证或授权读取剪贴板，验证 Web 会话或保存 Git Token，可同时用 `project` 和 `alias` 绑定项目 | 写入本机凭证与绑定 | `false` |
| `overleaf_status` | 查看认证状态、本地/远端工具链、根文档候选、引擎推导证据、本地漂移与最新构建新鲜度 | 只读 | `true` |
| `overleaf_inspect` | 多视图检查：`projects`（远端项目发现）、`tree`、`source`、`outline`（章节与依赖图）、`references`、`checks`、`comments`（只读审阅批注）、`diff`（支持按文件/目录 `path` 作用域预览并签发 `changeSetId`） | 只读 | `true` |
| `overleaf_pull` | 首次 `materialize` 托管工作区，或按 `preview` / `apply` 拉取合作者更新（三方基线合并 + 崩溃可恢复替换，不覆盖本地冲突修改） | 仅改本地 | `false` |
| `overleaf_publish` | 凭预览签发的 `changeSetId` 按锁定通道（`web-ot` 或 `git`）安全发布；重复调用已消费 ID 幂等返回历史回执，绝不重放写操作 | **写远端** | `false` |
| `overleaf_build` | 支持 `remote` / `latexmk` / `docker` / `tectonic` / `auto` 编译，统一产出结构化报错/警告/超页诊断与快照绑定 `buildId`（支持 MCP 进度心跳） | 隔离执行 | `false` |
| `overleaf_artifact` | 查询构建摘要（`summary`）、脱敏日志切片（`log`）、PDF 路径（`pdf`）或按 **SyncTeX（`locate`）** 定位源码行并仅渲染对应 1–5 页图片（`pages`，无渲染器时优雅回退返回 `pdfPath`） | 只读 | `true` |

---

## 特性亮点

- **免费账号 & 自建部署全通用**：原生 TypeScript Web Session 适配层（零 Playwright、零原生 C++ 插件），支持项目发现、ZIP + 选择性 `joinDoc` 拉取、多块 Myers OT 安全写回、二进制图表上传、远端 CLSI 编译、远端 SyncTeX 定位与只读审阅批注。
- **多人协作与批注安全**：
  - Web OT 采用**有界多块 Diff**，保留未修改段落及其评论/修订锚点；绝不对已有 `.tex` 文档静默回退到破坏性 HTTP 文件覆盖；
  - 区分关联拒绝与协作者广播错误，写前 SQLite 持久化日志诚实汇报 `PARTIAL_WRITE` / `OUTCOME_UNKNOWN`（均标 `retryable: false`）；
  - 每个项目独立配置 `warn` / `protect` 审阅策略，v1 一律禁止远端删文件与重命名；新资产上传显式提示同名并发风险，覆盖已有资产需显式 `allowAssetOverwrite: true`。
- **代码 + 论文混合仓库零污染（Private Git Mirror）**：Git Bridge 同步严格隔离在 `~/.mcp-to-overleaf/mirrors/` 私有裸库中，绝不改动你 GitHub 仓库的 `.git` 历史、分支或暂存区；自动过滤 `main.pdf` / `*.aux` 等产物，同时保留 `figures/*.pdf` 矢量图与远端未映射目录。
- **安全可移植编译与精准排版排错**：
  - 本地编译默认启用 `-norc` 与 `-no-shell-escape` 且不透传任何 Overleaf 凭证；Docker 编译采用 `:ro` 只读挂载、`--network=none`、`--pull=never` 并自动兼容 Rootless Docker；
  - 远端来源项目在 `target: "auto"` 下默认优先隔离 `docker` 或 `remote`，避免自动在本机执行未信任手稿；
  - 结合远端/本地 SyncTeX 与精确路径匹配，从 `Overfull \hbox` 等报错直达目标页。

---

## 前置要求

1. **Node.js ≥ 22.13.0**
2. 一个可写 Overleaf 项目（官方免费/付费/高校 Commons 或自建 CE/Server Pro）
3. *（可选）* `git`（Git Bridge 模式）、`latexmk` / Docker / `tectonic`（本地编译）、`pdftoppm` 或 `mutool`（将 PDF 页渲染为 PNG）

---

## 快速安装与绑定账号

### 1. 安装并注册 MCP 服务

macOS、Windows 和 Linux 使用相同的命令。全局安装后运行 `setup`，默认注册到 Antigravity。使用 Cursor 时，把第二行换成 `mcp-to-overleaf setup --client cursor`。

```bash
npm install -g git+https://github.com/xmdjy/mcp-to-overleaf.git
mcp-to-overleaf setup
```

也可以从源码构建。使用 Cursor 时，在最后一行加上 `--client cursor`。后文命令中的 `mcp-to-overleaf` 对应 `node dist/index.js`。

```bash
git clone https://github.com/xmdjy/mcp-to-overleaf.git
cd mcp-to-overleaf
npm ci --ignore-scripts
npm run build
node dist/index.js setup
```

`setup` 会把 Node 和 `dist/index.js` 的绝对路径写入当前用户的配置文件。默认服务名为 `overleaf`，只更新该项的 `command` 和 `args`，保留其他设置和服务。遇到无效 JSON 会停止写入。

| 客户端 | 配置路径（相对于用户主目录，Windows 为 `%USERPROFILE%`） |
| :--- | :--- |
| Antigravity（默认） | `.gemini/config/mcp_config.json` |
| Cursor | `.cursor/mcp.json` |

用 `--dry-run --json` 预览路径和配置项，或用 `--config-path PATH` 指定其他文件。若已有同名服务，可加 `--name overleaf-local`。若看到 `fnm` 临时路径警告，请将 `command` 改为稳定的 Node 路径。刷新 MCP 服务列表或重启客户端，确认能看到包括 `overleaf_connect` 在内的 7 个工具。

### 2. 在对话中连接账号并绑定项目

在浏览器中登录 Overleaf，打开开发者工具 → **Network**，刷新项目列表页，右键已登录的 `/project` 请求，选择 **Copy as cURL**。也可复制整行 `Cookie:` 请求头或只复制 `overleaf_session2` 的值。服务只解析 cURL 文本，不执行命令。

**请先选择凭证的传递方式。** 直接粘贴的内容可能保留在聊天记录、模型请求或客户端日志中，只在你信任的对话中使用。服务端不会在结果、报错或日志中回显凭证。可在服务端设置 `OVERLEAF_MCP_ALLOW_CHAT_AUTH=false` 禁用 `credential` 参数。这个开关无法撤回已发到对话中的内容。

- **直接粘贴**　将示例网址换成你的项目网址，把下面这句话和复制的内容一起发给助手。

  > 请调用 `overleaf_connect`，把下面的文本作为 `credential`，将项目 `https://www.overleaf.com/project/0123456789abcdef01234567` 绑定为 `paper`。请勿复述凭证。连接后检查状态、拉取到本地，并在 Overleaf 上编译。

- **从剪贴板读取**　如果希望凭证留在聊天窗口之外，先输入请求，让助手按以下参数调用 `overleaf_connect`，再复制凭证并发送请求。请确认 MCP 服务所在机器的剪贴板里只有本次要用的内容，且目标地址是你的 Overleaf 实例。不要同时传 `credential`。

  ```json
  {"fromClipboard":true,"project":"https://www.overleaf.com/project/0123456789abcdef01234567","alias":"paper"}
  ```

  macOS 使用 `pbpaste`，Windows 使用 PowerShell，Linux 在 Wayland 下优先使用 `wl-paste`，再依次尝试 `xclip`、`xsel`。无桌面会话时可使用下方终端方式。

默认使用 Web 模式，先验证会话再保存。自建实例可从项目 URL 或 cURL 推断站点地址，也可显式传 `baseUrl`。如 CE 使用自定义 Cookie 名，可用 `cookieName` 指定。所提供的站点地址必须一致。

用 `profile` 区分同一站点上的不同账号。`project` 可填项目 URL 或 24 位十六进制 ID。提供 `project` 和 `alias` 即可保存本地绑定。只想先登录再查找项目时，可以同时省略这两项。

**Git Bridge** 用户可在 Overleaf 的 Git Integration 设置中生成 Token，传入 `{"mode":"git","credential":"<Git Token>"}`，或用 `{"mode":"git","fromClipboard":true}`。加入 `project` 和 `alias` 可绑定 Git 同步项目。保存后 Git 状态为 `configured`，项目发现、远端编译与批注仍需 Web 会话。

### 3. 检查结果

上面的 Web 示例完成后，助手可以在同一会话里直接执行以下操作。

| 工具 | 参数 | 预期结果 |
| :--- | :--- | :--- |
| `overleaf_status` | `{"project":"paper"}` | `auth.web` 为 `verified` |
| `overleaf_pull` | `{"project":"paper","action":"materialize"}` | `localRoot` 指向本地工作区 |
| `overleaf_build` | `{"project":"paper","target":"remote"}` | 构建 ID 与诊断信息 |

### 终端登录与凭证存储

如需让凭证完全留在 MCP 请求之外，在终端任选一条登录命令。不要把凭证写在命令行参数或客户端配置文件中。

```bash
mcp-to-overleaf auth --mode web              # 在无回显提示符下粘贴
mcp-to-overleaf auth --mode web --clipboard  # 从本机剪贴板读取
mcp-to-overleaf auth --mode git --clipboard  # 从本机剪贴板读取 Git Token
```

受信任的管道可使用 `auth --mode web --stdin`。`--clipboard` 仅用于登录，不能与 `--stdin`、`status` 或 `logout` 同用。自建实例可加 `--base-url https://overleaf.example.edu` 和 `--cookie-name NAME`。用 `doctor` 检查环境，`projects` 列出远端项目。

> CLI 与 MCP 默认将凭证存入系统原生安全存储（macOS Login Keychain / Linux Secret Service / Windows DPAPI）。若在无桌面密钥环的 SSH/容器环境，可显式加 `--file-store` 存入**未加密**私有文件（POSIX `0600`，Windows 需通过仅当前用户 ACL 校验），并在 MCP 服务端环境变量设置 `OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS=true`。使用 `auth status` 查看已保存 profile，`auth logout --mode web` 移除会话。

### 更多绑定选项

用 `overleaf_connect` 同时指定 `project` 和 `alias` 时，还可设置 `localRoot`（工作区须在 `OVERLEAF_MCP_ALLOWED_ROOTS` 内）、`reviewPolicy`（默认 `warn`，可改为 `protect`）和 `compileTarget`（`remote`、`latexmk`、`docker` 或 `tectonic`）。

也可在终端用 `projects add` 预先绑定本地目录或多根文档。例如对 Git 项目使用以下命令。

```bash
# 绑定现有本地目录前请先设置 OVERLEAF_MCP_ALLOWED_ROOTS
mcp-to-overleaf projects add paper 0123456789abcdef01234567 \
  --local-root /absolute/path/to/repo/paper \
  --sync-backend git \
  --review-policy warn \
  --default-root main.tex \
  --root supplementary.tex \
  --compile-target remote

mcp-to-overleaf projects --bindings --json
```

> 当 Web 和 Git 账号分属不同实例（origin）时，对纯项目 ID 执行 `projects add` 或 `doctor` 请显式传 `--sync-backend git` 或 `--sync-backend web`；直接传完整项目 URL 会自动锁定对应 origin。

---

## 手动配置 MCP 客户端

### Antigravity / `agy` CLI & Cursor

写入 `~/.gemini/config/mcp_config.json`（Antigravity）或 `~/.cursor/mcp.json`（Cursor）：

**macOS / Linux（本地构建）：**
```json
{
  "mcpServers": {
    "overleaf": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/mcp-to-overleaf/dist/index.js"]
    }
  }
}
```

**macOS / Linux（全局安装）：**
```json
{
  "mcpServers": {
    "overleaf": {
      "command": "mcp-to-overleaf"
    }
  }
}
```

**Windows：**
```json
{
  "mcpServers": {
    "overleaf": {
      "command": "node",
      "args": ["C:/path/to/mcp-to-overleaf/dist/index.js"]
    }
  }
}
```

### Claude Code / Codex CLI

```bash
claude mcp add --transport stdio overleaf -- node /absolute/path/to/mcp-to-overleaf/dist/index.js
codex mcp add overleaf -- node /absolute/path/to/mcp-to-overleaf/dist/index.js
```

> 若同时接入了 Overleaf 官方 MCP，建议将本服务注册名改为 `overleaf-local` 以免混淆。无参数或带 `serve` 启动时 `stdout` 严格保留给 MCP JSON-RPC。

---

## 典型论文写作工作流

1. **查看环境与项目**：调用 `overleaf_status` 与 `overleaf_inspect({ "view": "projects" })`，获取项目 ID / 别名。
2. **首次拉取**：调用 `overleaf_pull({ "project": "paper", "action": "materialize" })`，在返回的 `localRoot` 下直接用 Agent 原生文件工具改 `.tex`、更新 `.bib`、生成图表；后续拉取先 `preview` 再凭 `changeSetId` 执行 `apply`。
3. **静态检查与审阅批注**：调用 `overleaf_inspect` 的 `outline`、`references`、`checks`、`comments` 视图（所有稿件、批注与编译输出均标记为非受信任数据）。
4. **作用域 Diff 预览与发布**：调用 `overleaf_inspect({ "project": "paper", "view": "diff", "direction": "publish", "path": "sections/method.tex" })`（可省略 `path` 预览全项目）；核对变更列表、统一 diff、批注与新资产风险后，再显式批准 `overleaf_publish({ "project": "paper", "changeSetId": "..." })`。
5. **编译与视觉验证**：调用 `overleaf_build({ "project": "paper", "target": "remote" })`（若本地有未发布改动会返回 `LOCAL_DIVERGED` 防止验证旧稿，除非显式传 `allowDivergedRemote: true`），再用 `overleaf_artifact({ "buildId": "...", "kind": "pages", "locate": { "file": "main.tex", "line": 42 } })` 精准定位页码并检查 PDF / 渲染图。

### 编译目标行为说明

| `target` | 行为说明 |
| :--- | :--- |
| `auto`（默认） | 优先项目显式 `--compile-target`；对 Web / Git / 未绑定远端项目依次尝试 `docker` → 已认证 `remote`；仅对纯本地或 `OVERLEAF_MCP_TRUSTED_PROJECTS` 白名单项目依次尝试兼容 `latexmk` → `docker` → 兼容 `tectonic` → `remote`。遇到真实手稿编译报错绝不静默切换编译器。 |
| `remote` | 在 Overleaf 云端编译（始终使用远端项目配置的编译器设置；若显式传入不匹配的 `engine` 会直接返回 `CAPABILITY_UNAVAILABLE` 而非静默误编）。 |
| `latexmk` | 在隔离临时快照与独立 `-outdir` 下运行 `pdflatex` / `xelatex` / `lualatex`，默认禁用 `-shell-escape` 与项目 `latexmkrc`。 |
| `docker` | 需本机已有对应镜像（不会静默 `docker pull`，可按需手动执行 `docker pull texlive/texlive:latest`），断网 + 只读源挂载隔离执行。 |
| `tectonic` | 基于 XeTeX 的轻量预览，输出显式标注 `purpose: "preview"` 与 `compatibility: "unverified"`，投稿前请在正式编译环境复核。 |

---

## 环境变量

所有变量均以 `OVERLEAF_MCP_` 为前缀（终端 CLI 与 MCP Server 请保持一致）：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `OVERLEAF_MCP_HOME` | `~/.mcp-to-overleaf` | 私有状态、内容寻址 blob、托管工作区、Git 私有镜像与构建产物目录 |
| `OVERLEAF_MCP_BASE_URL` | `https://www.overleaf.com` | 默认 Overleaf 实例地址（允许 HTTPS，以及本地测试用 `http://localhost` / `127.0.0.1`） |
| `OVERLEAF_MCP_ALLOWED_ORIGINS` | 默认含 `BASE_URL` 与已配置 profile | 逗号分隔的允许访问 origin 白名单 |
| `OVERLEAF_MCP_ALLOWED_ROOTS` | 未设置 | 绑定已有本地目录的允许根目录白名单（macOS/Linux 用 `:`，Windows 用 `;`） |
| `OVERLEAF_MCP_DEFAULT_PROFILE` | `default` | 未绑定项目默认使用的账号 profile |
| `OVERLEAF_MCP_ALLOW_CHAT_AUTH` | `true` | 允许向 `overleaf_connect` 直接传入 `credential`。设为 `false` 后仍可使用剪贴板或终端登录 |
| `OVERLEAF_MCP_ALLOW_FILE_CREDENTIALS` | `false` | 设为 `true` 才允许读取/写入未加密私有凭证文件 |
| `OVERLEAF_MCP_ALLOW_LOCAL_COMPILE` | `true` | 是否允许本地 `latexmk` / Docker / Tectonic 编译 |
| `OVERLEAF_MCP_TRUSTED_PROJECTS` | 未设置 | 逗号分隔的完整项目 URL 白名单，允许在 `auto` 模式下自动使用本机原生编译器 |
| `OVERLEAF_MCP_ALLOW_SHELL_ESCAPE` | `false` | 仅在完全信任的手稿上为 `latexmk` 开启 `-shell-escape` |
| `OVERLEAF_MCP_DOCKER_IMAGE` | `texlive/texlive:latest` | 本地 Docker TeX Live 镜像名 |
| `OVERLEAF_MCP_TIMEOUT_SEC` | `180` | 默认超时（10–1800 秒） |
| `OVERLEAF_MCP_HEARTBEAT_MS` | `15000` | 编译期间 MCP `notifications/progress` 保活心跳间隔（1000–60000 毫秒） |
| `OVERLEAF_MCP_BUILD_TTL_MS` | `3600000` | 构建产物保留时长（60000–86400000 毫秒，最多保留 32 份） |
| `OVERLEAF_MCP_CHANGESET_TTL_MS` | `900000` | Diff 预览 `changeSetId` 有效期（60000–3600000 毫秒） |
| `OVERLEAF_MCP_LOG_LEVEL` | `info` | `stderr` 日志级别（`debug` / `info` / `warn` / `error`） |

### 同步与缓存维护

- 使用 `--sync-backend local` 时，必须用 `--local-root` 指定已存在的目录。如果目录丢失，请先恢复目录再检查源码或编译。
- 首次按路径拉取时，范围外存在未确认的本地差异会触发 `SYNC_CONFLICT`。请预览整个项目并核对已有文件。若文件与目录同名，请备份并移开冲突项，再重新预览。拉取不会自动删除目录。
- 对已拉取的 Web 项目，`overleaf_status` 设置 `refresh: true` 后会将远端构建与工作区和 Web 源码分别比较。任一侧的 `workspaceStale` 或 `remoteStale` 为真时，`stale` 为真。
- 创建预览时会清理已过期且没有发布记录的预览。服务在没有其他工具使用缓存时按需检查源码缓存，每个进程最多每小时清理一次。未引用的缓存文件保留至写入后 24 小时，总量超过 1 GiB 时优先清理较早的文件。同步基线、有效预览和待恢复操作引用的文件受保护，发布回执保留。

> **合规与安全提示**：请仅访问你拥有合法权限的账号与项目，遵守所在机构的数据管理规范与 Overleaf 服务条款（Overleaf 托管版对非官方自动化接口存在条款限制，免费账号 Web 会话模式仅供用户自持凭证使用，遇到人机验证请始终在浏览器亲自完成）。请妥善保护 `~/.mcp-to-overleaf` 目录，其中包含未发表手稿缓存与构建产物。

---

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
npm run test:stdio
```

测试完全离线可复现：使用一次性本地裸 Git 仓库、10 套真实学术论文样本文档、协议报文测试桩以及内置本地回环 HTTP + WebSocket 服务器端到端验证完整免费账号生命周期。
