# Google Drive MCP Server (TypeScript / OAuth 2.0 / Full Read & Write)

一个标准的 **Model Context Protocol (MCP)** 本地服务端，基于官方 [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) 与 [`googleapis`](https://developers.google.com/workspace/drive/api/guides/manage-downloads) 开发，使用 **OAuth 2.0 桌面端授权**，为本地 Agent（Claude Desktop、Cursor、Windsurf、LangGraph、OpenClaw 等）提供完整的 Google Drive 读写与权限管理能力。

## 核心特性

- **标准 MCP 协议（stdio）**：兼容所有支持 stdio 的本地 MCP 客户端；所有日志仅输出至 `stderr`，避免污染 `stdout` JSON-RPC 通道。
- **OAuth 2.0 本地闭环授权**：内置 `auth` 子命令，通过 `127.0.0.1` 临时回调服务完成浏览器授权与 CSRF `state` 校验，以 `0600` 权限持久化 `token.json`，并在运行期自动刷新并回写过期 Access Token。
- **完整读写与智能导出**：
  - 自动将 Google Docs 导出为 Markdown、Google Sheets 导出为 CSV、Google Slides 导出为纯文本、Google Drawings 导出为 SVG。
  - 原生图片文件直接返回 MCP `image` 内容块，方便多模态 Agent 识图。
  - 支持直接从本地磁盘上传文件，或将云端文件流式下载到本地路径。
  - 永久删除内置 `confirm: true` 二次防误删保护，日常推荐使用可恢复的移入回收站工具。
- **patch-relay 微服务**：内置 Drive 中转提交的自动化接收端——随插件请求唤醒（空闲自动挂起），按间隔轮询私有 Drive 文件夹，校验、测试并推送补丁；无法自动完成的提交连同完整日志原样留在 Drive，并写成 `needs_human` 反馈。也可通过 6 个 MCP 工具手动触发检查、查看状态与反馈。
- **MCP Resource 支持**：除 20 个工具外，额外暴露 `gdrive://files/{fileId}` Resource Template，支持客户端直接按 URI 读取文件。

## 工具清单（20 Tools + 1 Resource）

| 工具名称 | 类型 | 功能说明 |
| :--- | :--- | :--- |
| `gdrive_search_files` | 只读 | 按关键词、MIME 类型、目录或原始 Drive v3 查询语法检索文件（含共享云端硬盘） |
| `gdrive_list_folder` | 只读 | 列出指定文件夹内容（默认 `root` 我的云端硬盘） |
| `gdrive_get_file_metadata` | 只读 | 获取文件/目录的完整元数据（大小、所有者、修改时间、链接、父目录等） |
| `gdrive_read_file` | 只读 | 读取文件内容，自动导出 Google Workspace 文档，图片返回原生 MCP image 块 |
| `gdrive_download_file` | 读写 | 将云端文件（或导出后的 Workspace 文档）直接下载到本地磁盘路径 |
| `gdrive_create_folder` | 写入 | 创建新文件夹 |
| `gdrive_create_file` | 写入 | 从文本、Base64 或本地文件上传创建新文件，可选转换为原生 Google Docs/Sheets |
| `gdrive_update_file_content` | 写入 | 更新已有文件的内容（支持文本、Base64 或本地文件） |
| `gdrive_update_file_metadata` | 写入 | 重命名、修改描述、加星标或跨文件夹移动文件 |
| `gdrive_copy_file` | 写入 | 复制已有文件到指定目录 |
| `gdrive_trash_file` | 写入 | 安全移入回收站（`trashed: true`）或从回收站恢复（`trashed: false`） |
| `gdrive_delete_file` | 危险 | 永久删除文件（跳过回收站，强制要求 `confirm: true`） |
| `gdrive_list_permissions` | 只读 | 查看文件当前的共享权限列表 |
| `gdrive_manage_sharing` | 写入 | 授予（`grant`）或撤销（`revoke`）用户/群组/域名/公开链接权限 |
| `gdrive_relay_check_now` | 写入 | 立即执行一轮中转提交自动化（`wait:false` 则在后台启动） |
| `gdrive_relay_list_submissions` | 只读 | 列出 inbox/applied/rejected 中的提交及其最新状态 |
| `gdrive_relay_read_feedback` | 只读 | 读取某个提交的 `feedback.md`、`result.json`/`reject.json`/`needs-human.json` 与 `status.json` |
| `gdrive_relay_watch_start` | 写入 | 启动后台轮询（默认每 60 秒） |
| `gdrive_relay_watch_stop` | 写入 | 停止后台轮询（已在跑的一轮会跑完） |
| `gdrive_relay_watch_status` | 只读 | 查看轮询状态、上次运行摘要与脱敏后的有效配置 |

Resource Template：`gdrive://files/{fileId}`

---

## 快速开始

### 1. 准备 Google Cloud OAuth 2.0 凭证

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建或选择一个项目。
2. 前往 **APIs & Services → Library**，搜索并启用 **Google Drive API**。
3. 前往 **Google Auth Platform / OAuth consent screen**：
   - 应用类型选择 **External**（个人账号）或 **Internal**（Google Workspace 组织）。
   - 如果为 External 测试状态，在 **Test users** 中添加你自己的 Google 邮箱。
   - 在 Scopes 中包含 `https://www.googleapis.com/auth/drive`。
4. 前往 **APIs & Services → Credentials → Create Credentials → OAuth client ID**：
   - Application type 选择 **Desktop app**。
   - 创建后点击 **Download JSON**，将下载的文件保存为项目根目录下的 `credentials.json`（或 `~/.config/gdrive-mcp/credentials.json`）。

### 2. 安装依赖与编译

需要 **Node.js >= 18.17**（推荐 Node 20+）：

```bash
npm install
npm run build
```

### 3. 完成首次 OAuth 2.0 授权

```bash
npm run auth
```

执行后会自动在本地 `http://127.0.0.1:3456/oauth2callback` 启动一次性回调监听，并打开浏览器完成授权。授权成功后会生成 `token.json`（权限 `0600`）。

检查当前凭证和 Token 状态：

```bash
npm run auth:status
```

#### 授权有效期（Testing 模式必读）

当 OAuth 同意屏幕处于 **External + Testing** 时，Google 签发的 refresh token **只有 7 天有效期**，过期后工具调用会返回 `invalid_grant`。本服务会记录 refresh token 的签发时间，并在以下位置提示剩余天数：

- `npm run auth:status`：输出 `refreshTokenDaysLeft` / `refreshTokenExpiresAt`；估算已过期时以非零状态码退出（临期只提示）
- 服务启动时：向 `stderr` 打印到期提醒

过期或临期时重跑 `npm run auth` 即可续期。升级前生成的旧 `token.json` 没有签发时间记录，此时状态中 `refreshTokenExpiryKnown` 为 `false`，不做任何猜测（文件 mtime 会被 token 刷新改写，不能当作签发时间），只需重新授权一次即可开始记录。

若已将应用切换为 **Internal** 用户类型（需 Google Workspace / Cloud Identity 组织），refresh token 不会过期，可将 `GDRIVE_REFRESH_TOKEN_TTL_DAYS` 设为 `0` 关闭估算。

### 4. 运行自动化测试

```bash
npm test
```

---

## 接入本地 Agent（MCP 客户端配置）

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "google-drive": {
      "command": "node",
      "args": ["/ABS/PATH/TO/gdrive-mcp-server/dist/index.js"],
      "env": {
        "GDRIVE_CREDENTIALS_PATH": "/ABS/PATH/TO/gdrive-mcp-server/credentials.json",
        "GDRIVE_TOKEN_PATH": "/ABS/PATH/TO/gdrive-mcp-server/token.json"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "google-drive": {
      "command": "node",
      "args": ["/ABS/PATH/TO/gdrive-mcp-server/dist/index.js"],
      "env": {
        "GDRIVE_CREDENTIALS_PATH": "/ABS/PATH/TO/gdrive-mcp-server/credentials.json",
        "GDRIVE_TOKEN_PATH": "/ABS/PATH/TO/gdrive-mcp-server/token.json"
      }
    }
  }
}
```

---

## Relay 微服务：自动处理 Drive 提交

在无法直接推送 GitHub 的机器上，`patch-relay` 通过私有 Google Drive 文件夹传递补丁（详见 `patch-relay` skill 与 `patch-relay/_protocol.md`）。本服务同时是这个协议的**自动接收端**：

- 默认每 **60 秒** 扫描一次 `<root>/<repo>/inbox`，按时间从旧到新处理提交；只接手 `status.json` 为 `uploaded`（或接收端进行中状态）的提交，缺状态 / `packaged` 一律等下一轮，避免处理上传到一半的目录；
- 同一提交**只由一个接收端处理**：认领写入 `received` 后回读确认归属（Drive 没有 CAS，抢先写入者胜出，落败者退回下一轮）；其它接收端在租期内（`GDRIVE_RELAY_CLAIM_LEASE_SEC`，默认 900 秒）不碰它；同机还有按提交粒度的锁文件，处理期间自动续期，崩溃后租期到期自动接管；
- 逐项校验：名称与路径安全 → `manifest.json` → 每个文件的 sha256 → 基线（series 要求 `origin/<branch>` 与 manifest 的 `baseCommit` **或** `baseTree` 一致——接收端的 `git am` 会改提交 ID 而内容不变；quick 比对文件名里的 `base7`，bundle 不比对基线）→ `git am --3way`（bundle 模式改为 `git bundle verify` + `git fetch HEAD:refs/relay-import/head`）→ 树校验 → 测试；
- 通过后推送到 **`refs/heads/relay/<stamp>-auto`**（永不推受保护分支、永不 force push）；若该分支已由崩溃的上一轮推过且内容相同，直接记为成功，不重复推送；状态停在 `pushed` 的提交只补做远端确认和收尾，不重跑应用与测试；seed 模式可新建 GitHub 仓库并推送；
- 测试命令在**独立的临时 clone** 里运行（自己的 `.git/config` 和 hooks），跑完后再检查推送用的 clone 有没有被改写（remote URL、`url.*`/`http.*`/hooks 等），有改动就拒绝推送并转 `needs_human`；所有 git 调用都用空 hooks 目录；
- 结果完整写回 Drive：`status.json`（追加式事件流）、`feedback.md`、`result.json` / `reject.json` / `needs-human.json`、`automation.log`（脱敏 + 截断）；
- 能自动完成的提交移到 `applied/`，确定失败的移到 `rejected/`，**需要人工的留在 `inbox/` 并标成 `needs_human`**，自动化不再触碰。
- **插件唤醒（默认）**：随 MCP 服务启动时，轮询器只“上膛”不运行——握手、`tools/list` 这类探活流量不算活动；第一个真正的 MCP 请求（`tools/call` / `resources/read` / `prompts/get`）才唤醒它并立即检查一次，之后按 `intervalSec` 轮询；连续 `idleSuspendSec`（默认 300 秒）没有请求就自动挂起（清掉定时器，进程不再访问 Drive），下一次请求再唤醒。也就是说，只要有 Agent 在用它，Drive 每分钟被检查一次；没人用时，插件零后台流量。可用 `GDRIVE_RELAY_IDLE_SUSPEND_SEC=0` 关闭挂起，或在 MCP 里显式 `gdrive_relay_watch_start` 开启常驻轮询。

### 1. 配置文件 `relay.config.json`

查找顺序：`GDRIVE_RELAY_CONFIG` 指向的位置 → 当前工作目录 → **服务安装目录**（`dist/` 的上一级，MCP 客户端用别的工作目录启动本服务时靠它找到配置）→ `~/.config/gdrive-mcp/relay.config.json`：

```json
{
  "enabled": true,
  "autoStart": true,
  "driveRootName": "patch-relay",
  "intervalSec": 60,
  "push": "relay-branch",
  "allowRepoCreate": false,
  "maxSubmissionsPerRun": 3,
  "testTimeoutSec": 900,
  "repos": {
    "waw-plugin": {
      "remote": "acme/waw-plugin",
      "test": "npm test",
      "testTimeoutSec": 600
    },
    "new-project": {
      "owner": "acme"
    }
  }
}
```

- `remote`：HTTPS URL 或 `owner/name`（自动展开为 `https://github.com/owner/name.git`）；只做 seed 建仓的仓库可以只写 `owner`。
- `test`：在仓库目录执行的测试命令（Windows 走 `cmd.exe /c`，其他平台走 `/bin/sh -c`）；留空表示跳过测试但记录 "not run"。
- `push`：`relay-branch`（默认）或 `never`（只本地应用并测试，然后留 `needs_human` 供人工推送）。
- `allowRepoCreate`：seed 模式是否自动创建 GitHub 仓库（默认关闭；关闭时验证+测试通过后停在 `needs_human`）。
- `repos` 的 key 必须与 Drive 里的仓库文件夹名**完全一致**（大小写敏感）；seed 新仓库还要求条目带 `owner`、开启建仓、并在环境里提供 git token，缺任何一项会自动停在 `needs_human`——这是终态，补完配置后需要发送端用新 stamp 重发（或人工建仓推送）。

环境变量可覆盖同名字段：`GDRIVE_RELAY_ENABLED`、`GDRIVE_RELAY_AUTOSTART`、`GDRIVE_RELAY_ROOT`、`GDRIVE_RELAY_INTERVAL_SEC`、`GDRIVE_RELAY_IDLE_SUSPEND_SEC`、`GDRIVE_RELAY_WORKDIR`、`GDRIVE_RELAY_PUSH`、`GDRIVE_RELAY_ALLOW_REPO_CREATE`、`GDRIVE_RELAY_MAX_PER_RUN`、`GDRIVE_RELAY_TEST_TIMEOUT_SEC`、`GDRIVE_RELAY_MAX_LOG_BYTES`、`GDRIVE_RELAY_MAX_FILE_BYTES`、`GDRIVE_RELAY_CLAIM_LEASE_SEC`、`GDRIVE_RELAY_GIT_NAME`、`GDRIVE_RELAY_GIT_EMAIL`。

`idleSuspendSec`（默认 300，`0` = 不挂起）只影响插件内的轮询：常驻的 `relay --watch` 进程没有 MCP 活动可依据，始终按 `intervalSec` 轮询。

### 2. GitHub token（推送 / 建仓）

token **只从环境变量读取，绝不写入磁盘或 Drive**：

```powershell
$env:GDRIVE_RELAY_GIT_TOKEN = "github_pat_..."
npm run relay -- --watch
```

也接受 `GITHUB_TOKEN` / `GH_TOKEN`。token 通过 `GIT_CONFIG_COUNT` + `http.https://github.com/.extraheader` 注入，因此不会出现在命令行参数、remote URL 或 `git remote -v` 中；所有写回 Drive 的日志都会再做一次脱敏（`ghp_*`、`github_pat_*`、`x-access-token:...@`、`Bearer ...`）。

### 3. 运行方式

```powershell
npm run relay            # 执行一轮后退出（适合计划任务）
npm run relay:watch      # 常驻轮询（Ctrl-C 停止）
npm run relay:status     # 打印配置、轮询状态与全部提交（JSON）
```

- **随插件唤醒（推荐，无需常驻进程）**：`relay.config.json` 存在、`enabled`/`autoStart` 为真且至少配置了一个仓库时，MCP 服务启动即“上膛”，但只有收到真正的 MCP 请求才唤醒并开始检查，空闲 `idleSuspendSec` 后自动挂起；Agent 可通过 `gdrive_relay_watch_status` 查看 `onDemand` / `suspended`，用 `gdrive_relay_check_now` 立即检查，或用 `gdrive_relay_watch_start` 改为常驻轮询。
- **Windows 计划任务**（每分钟执行一次，等价于 `--once`）：
  ```powershell
  schtasks /Create /TN "gdrive-relay" /SC MINUTE /MO 1 /TR "\"C:\Program Files\nodejs\node.exe\" \"D:\workspace\gdrive-mcp-server\dist\index.js\" relay" /F
  ```
- **systemd / pm2**：用 `node dist/index.js relay --watch` 即可，`WORKDIR` 默认在 `%LOCALAPPDATA%\gdrive-relay`（Windows）或 `~/.cache/gdrive-relay`。

### 4. 状态与退出码

- `status.json` 由接收端追加 `received → verified → tested → pushed → applied`，或直接写 `rejected` / `needs_human`。
- `npm run relay` 打印一轮摘要，单轮内出现的错误记录在 `run.summary.errors` 中（不会中断后续仓库）；仅在 `enabled=false` 时以非零码退出。计划任务如需告警，可检查输出里的 `errors` 数组是否为空。

---

## 项目目录结构

```text
gdrive-mcp-server/
├── src/
│   ├── index.ts          # CLI 与 StdioServerTransport 入口
│   ├── config.ts         # 环境变量与 .env 配置加载
│   ├── auth/
│   │   └── oauth.ts      # OAuth 2.0 桌面授权、本地回调与 Token 自动刷新
│   ├── drive/
│   │   └── service.ts    # Google Drive API v3 完整读写封装
│   ├── relay/
│   │   ├── config.ts     # relay.config.json + 环境变量
│   │   ├── engine.ts     # 单轮自动化：校验 → 应用 → 测试 → 推送 → 写回反馈
│   │   ├── service.ts    # 轮询循环与 MCP 可调用的门面
│   │   ├── git.ts        # git CLI 封装（token 经 extraheader 注入）
│   │   ├── github.ts     # seed 模式的建仓 REST 客户端
│   │   ├── store.ts      # Drive 文件夹/文件读写抽象
│   │   ├── command.ts    # 子进程执行（超时、输出截断）
│   │   └── redact.ts     # 日志脱敏与截断
│   └── mcp/
│       ├── server.ts     # 20 个 MCP Tools 与 ResourceTemplate 注册
│       └── wake.ts       # 插件请求唤醒 relay（tools/call、resources/read、prompts/get）
├── relay-kit/sender/     # 发送端 skill 与脚本（打包成 zip 放到 Drive）
├── tests/
│   ├── server.test.ts    # 基于 InMemoryTransport 的 MCP 端到端测试
│   ├── relay.test.ts     # 自动化引擎（假 Drive + 假 git）测试
│   ├── service.test.ts   # 插件唤醒/挂起生命周期与 relay 配置发现
│   └── wake.test.ts      # transport 唤醒钩子
├── package.json
├── tsconfig.json
├── tsconfig.test.json
├── .env.example
├── LICENSE
└── README.md
```

## 安全注意事项

- 切勿将 `credentials.json`、`token.json` 或 `.env` 提交到 Git 仓库（已在 `.gitignore` 中排除）。
- 完整读写使用 `https://www.googleapis.com/auth/drive` 权限范围；建议在 Agent 侧对 `gdrive_delete_file` 和 `gdrive_manage_sharing` 开启人工确认策略。

## 许可证

本项目采用 [PolyForm Noncommercial License 1.0.0](LICENSE)：可用作个人学习、研究、试验、爱好项目及其他非商业用途，允许修改和分发；任何商业用途需另行获得授权。
