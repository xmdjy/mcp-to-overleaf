# <img src="assets/icon.svg" width="48" height="48" align="absmiddle" alt=""> mcp-to-overleaf

让 AI 助手拉取 Overleaf 论文、修改 LaTeX、预览差异，再按你的确认发布并编译。免费账号可用。

[English](README.en.md) · [高级配置](docs/guide.md)

## 1. 安装

需要 Node.js 22.13+ 和 Git。使用 Overleaf 云端编译时，无需在本机安装 TeX。

```sh
git clone https://github.com/xmdjy/mcp-to-overleaf.git
cd mcp-to-overleaf
npm ci
npm link --ignore-scripts
```

保留这个目录，`npm link` 会将命令指向这里。

按客户端选一条命令，运行后重启客户端。

| 客户端 | 注册命令 |
| --- | --- |
| Codex | `codex mcp add overleaf -- mcp-to-overleaf` |
| Claude Code | `claude mcp add --transport stdio overleaf -- mcp-to-overleaf` |
| Cursor | `mcp-to-overleaf setup --client cursor` |
| Antigravity | `mcp-to-overleaf setup` |

## 2. 登录并绑定论文

```sh
mcp-to-overleaf auth --mode web
```

在浏览器登录 Overleaf，打开开发者工具的 **Network**，刷新项目列表。
右键 `/project` 请求，选择 **Copy as cURL**，粘贴到终端的隐藏提示符。**不要把凭证发到聊天里。**

把下方网址换成你的项目链接，运行一次即可将它命名为 `paper`。

```sh
mcp-to-overleaf projects add paper https://www.overleaf.com/project/0123456789abcdef01234567
```

## 3. 直接对助手说

> 首次拉取 paper 到本地，告诉我工作区路径，检查缺失的引用。

> 润色摘要，保留公式和引用，给我看修改前后的差异，先别发布。

> 我确认这份差异。发布到 Overleaf，云端编译并检查 PDF 首页。

换电脑或会话过期时重新登录。连接有问题时运行 `mcp-to-overleaf doctor`。
