# Google Drive MCP Server (TypeScript / OAuth 2.0 / Drive Collab)

一个本地 **Model Context Protocol (MCP)** 服务端，基于官方 [`@modelcontextprotocol/sdk`](https://github.com/modelcontextprotocol/typescript-sdk) 与 [`googleapis`](https://developers.google.com/workspace/drive/api/guides/manage-downloads)，使用 **OAuth 2.0 桌面端授权**。它为本地 Agent 提供 Google Drive 读写能力，并内置 **Drive Collab**：让两个 agent 通过 Drive 增量共享同一项目，轮流修改、测试、写优化总结并递归优化。

## 核心特性

- **标准 MCP 协议（stdio）**：兼容所有支持 stdio 的本地 MCP 客户端；所有日志仅输出至 `stderr`，不污染 `stdout` JSON-RPC 通道。
- **OAuth 2.0 本地闭环授权**：内置 `auth` 子命令，通过 `127.0.0.1` 临时回调服务完成浏览器授权与 CSRF `state` 校验，以 `0600` 权限持久化 `token.json`，运行期自动刷新并回写 Access Token。
- **Drive 读写与智能导出**：
  - Google Docs 导出 Markdown、Sheets 导出 CSV、Slides 导出纯文本、Drawings 导出 SVG。
  - 原生图片直接返回 MCP `image` 内容块，方便多模态 Agent 识图。
  - 支持本地文件上传与云端文件流式下载。
  - 删除只走可恢复的回收站（没有永久删除工具，也没有共享/权限工具）。
- **Drive Collab（增量协作 + 递归优化）**：
  - 项目文件发布到私有 Drive 文件夹后，任何有访问权的 agent 都能**增量** pull / push 单文件；manifest 记录每个文件的 fileId 与 sha256。
  - 每轮修改后由修改方跑测试、写 `evals/<round>-…json` 优化总结（before/after 指标与证据），再决定收敛还是交接给另一方继续优化。
  - 「修改方不被唤醒」：服务端记住本进程写入 `state.json` 的 `updatedBy`，watcher 只推进版本不发通知；`GDRIVE_COLLAB_SELF_AGENTS` 是额外保险。
  - **常驻定时扫描**：每 tick 只调一次 Drive `changes.list`（持久化 page token），按缓存的 `state.json` fileId 过滤；不扫目录树。changes 接口不可用时退化为每项目一次 `modifiedTime` 查询。
- **MCP Resource 支持**：除 16 个工具外，暴露 `gdrive://files/{fileId}` Resource Template 与 `gdrive://collab/events` 事件资源。

## 工具清单（16 Tools + 2 Resources）

| 工具名称 | 类型 | 功能说明 |
| :--- | :--- | :--- |
| `gdrive_search_files` | 只读 | 按关键词、MIME 类型、目录或原始 Drive v3 查询语法检索文件（含共享云端硬盘） |
| `gdrive_list_folder` | 只读 | 列出指定文件夹内容（默认 `root`） |
| `gdrive_get_file_metadata` | 只读 | 获取文件/目录元数据（大小、所有者、修改时间、链接、父目录等） |
| `gdrive_read_file` | 只读 | 读取文件内容，自动导出 Workspace 文档，图片返回原生 MCP image 块 |
| `gdrive_download_file` | 读写 | 将云端文件流式下载到本地路径 |
| `gdrive_create_folder` | 写入 | 创建新文件夹 |
| `gdrive_create_file` | 写入 | 从文本、Base64 或本地文件创建新文件，可选转换为原生 Docs/Sheets |
| `gdrive_update_file_content` | 写入 | 更新已有文件内容（文本、Base64 或本地文件） |
| `gdrive_update_file_metadata` | 写入 | 重命名、修改描述、加星标或跨文件夹移动 |
| `gdrive_trash_file` | 写入 | 移入回收站（`trashed: true`）或恢复（`trashed: false`） |
| `gdrive_collab_list_projects` | 只读 | 列出 `agent-collab/projects/index.json` 中的项目、是否被监视、版本/阶段/轮次 |
| `gdrive_collab_mark_project` | 写入 | 把项目 slug 加入/移出监视列表（只改 `index.json` 的 `watch` 数组） |
| `gdrive_collab_watch_start` | 写入 | 启动常驻定时扫描（服务默认随 MCP server 自启） |
| `gdrive_collab_watch_stop` | 写入 | 停止扫描，已产生的事件仍可读取 |
| `gdrive_collab_watch_status` | 只读 | 扫描状态、被监视项目、上次检测通道与错误 |
| `gdrive_collab_pending_changes` | 只读 | 读取变更事件；`sinceSeq` 游标，`waitSec` 长轮询（≤60s） |

Resources：`gdrive://files/{fileId}`、`gdrive://collab/events`

---

## 快速开始

### 1. 准备 Google Cloud OAuth 2.0 凭证

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建或选择一个项目。
2. 前往 **APIs & Services → Library**，启用 **Google Drive API**。
3. 前往 **Google Auth Platform / OAuth consent screen**：
   - 应用类型选择 **External**（个人账号）或 **Internal**（Google Workspace 组织）。
   - External 测试状态时，在 **Test users** 中添加你自己的 Google 邮箱。
   - Scopes 包含 `https://www.googleapis.com/auth/drive`。
4. 前往 **APIs & Services → Credentials → Create Credentials → OAuth client ID**：
   - Application type 选择 **Desktop app**。
   - 创建后点击 **Download JSON**，保存为项目根目录的 `credentials.json`（或 `~/.config/gdrive-mcp/credentials.json`）。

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

会在 `http://127.0.0.1:3456/oauth2callback` 启动一次性回调监听并打开浏览器。成功后生成 `token.json`（权限 `0600`）。

检查凭证与 Token 状态：

```bash
npm run auth:status
npm run collab:status
```

#### 授权有效期（Testing 模式必读）

当 OAuth 同意屏幕处于 **External + Testing** 时，refresh token **只有 7 天有效期**，过期后工具调用返回 `invalid_grant`。本服务记录签发时间并提示剩余天数：

- `npm run auth:status` 输出 `refreshTokenDaysLeft` / `refreshTokenExpiresAt`，已过期时以非零状态码退出；
- 服务启动时向 `stderr` 打印到期提醒。

重跑 `npm run auth` 即可续期。旧 `token.json` 没有签发时间时 `refreshTokenExpiryKnown` 为 `false`，不做猜测；重新授权一次即可开始记录。若应用已切换为 **Internal**，可将 `GDRIVE_REFRESH_TOKEN_TTL_DAYS=0` 关闭估算。

### 4. 运行测试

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

## Drive Collab：双 agent 递归优化

完整操作手册见 `collab-kit/SKILL.md`，权威格式见 `collab-kit/_protocol.md`（两份也上传到 Drive 的 `agent-collab/`）。

### 工作方式

1. **发布**：把项目目录镜像到 `agent-collab/projects/<slug>/`，写 `project.json`（目标、测试命令、指标）、`manifest.json`、`state.json`，并把自己的 `updatedBy` 写入状态。
2. **增量同步**：pull 按 manifest 的 fileId 下载变化文件；push 只上传 sha 变化的文件，`state.json` **最后写**，作为“本轮已落盘”的信号。
3. **测试与总结**：每轮由修改方执行 `testCommand`，在同一基准上测 before/after 指标，写 `evals/<round>-<stamp>-<agent>.json`，并把摘要放进 `state.lastEval`。没有数字/证据的“已优化”不算数。
4. **交接与递归**：值得继续时把 `state.owner` 改为另一方、`phase:"review"`、`next:[…]`。另一方被 watcher 通知后 pull、**重跑测试复核**、继续优化，形成往返。是否收敛由当前持球方判断（目标达成、连续两轮无提升、风险/成本过高、用户叫停）。
5. **收敛**：`phase:"converged"`、`owner:null`、`next:[]`；需要用户拍板时 `phase:"blocked"`。

### 变更监视

只监视 `projects/index.json` 中 `watch` 数组里的项目：

- 常驻定时扫描（默认 120s），每 tick 一次 Drive `changes.list`，用持久化 page token 过滤出被监视项目的 `state.json`；
- `state.json.version` 增大才产生事件，事件带 `phase` / `round` / `lastEval.summary`；
- **修改方不被唤醒**：`state.json` 的 `updatedBy` 就是「上次更改者」。本机 agent 名写在 `~/.cache/gdrive-collab/agent.json`（`{"agent":"Claude"}` 或 `{"agents":[…]}`），也接受 `GDRIVE_COLLAB_SELF_AGENTS`；本机任一进程写入的 `updatedBy` 还会带时间戳记进 `~/.cache/gdrive-collab/self-writes.json`（15 分钟窗口，跨进程共享）。命中这些来源的版本跳变只推进游标、不发通知，因此定时 `collab-check` 的新进程也不会把本机刚推送的版本当成外来变更；最后一次更改者同时写进 `cursor.json` 的 `updatedBy`；
- 通知形式为 MCP logging + `gdrive://collab/events` 资源更新 + `notifications/claude/channel`（仅当客户端用 `--channels` 选择了本 server 时才会变成一次模型回合）；拿不到时用 `gdrive_collab_pending_changes`（`sinceSeq` / `waitSec`）；
- 同一项目在 `GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC`（默认 30s）内只通知一次。

### 无人值守唤醒

MCP 服务端无法主动唤醒 Claude Desktop 的模型回合（日志通知只在客户端展示）。需要「有变更就自动开工」时，用一条定时任务（Routines / Scheduled）每 10 分钟执行一次单次检测：

```bash
node dist/index.js collab-check
```

它只做一次增量扫描并输出 `{ events, status }`；`events` 为空就结束，非空时再按 `collab-kit/SKILL.md` 进入 pull → 复核 → 优化 → push 的循环。游标持久化，所以即使上次扫描后进程已退出，期间落盘的版本也会被下一次 `collab-check` 报出来；本机自己推送的版本按上面「修改方不被唤醒」的规则跳过。

### 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `GDRIVE_COLLAB_ENABLED` / `GDRIVE_COLLAB_AUTOSTART` | `1` / `1` | 总开关 / 随 MCP server 启动扫描 |
| `GDRIVE_COLLAB_ROOT` | `agent-collab` | Drive 根文件夹名 |
| `GDRIVE_COLLAB_INTERVAL_SEC` | `120` | 扫描间隔 |
| `GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC` | `30` | 同项目通知冷却 |
| `GDRIVE_COLLAB_SELF_AGENTS` | 空 | 逗号分隔的本机 `updatedBy` 名字（与 agent 文件合并） |
| `GDRIVE_COLLAB_AGENT_FILE` | `~/.cache/gdrive-collab/agent.json` | 本机 agent 名文件（`agent` / `agents`） |
| `GDRIVE_COLLAB_SELF_WRITES` | `~/.cache/gdrive-collab/self-writes.json` | 跨进程共享的自写记录（15 分钟窗口） |
| `GDRIVE_COLLAB_CURSOR` | `~/.cache/gdrive-collab/cursor.json` | page token + 上次版本 + 上次更改者 |

### 访问权限

本 server **没有共享/权限工具**。协作前请让用户在 Drive 网页上把 `agent-collab`（或其项目文件夹）共享给伙伴的 Google 账号（writer / reader）；不要把文件夹设为 anyone。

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
│   │   └── service.ts    # Google Drive API v3 读写 + changes 增量接口
│   ├── collab/
│   │   ├── config.ts     # GDRIVE_COLLAB_* 环境变量与游标路径
│   │   ├── store.ts      # CollabStore 接口 + Drive 实现
│   │   ├── watcher.ts    # 增量检测、自写抑制、事件缓冲、长轮询、定时扫描
│   │   └── types.ts      # index/state/eval/事件/状态视图类型
│   └── mcp/
│       └── server.ts     # 16 个 MCP Tools 与 2 个 Resource 注册
├── collab-kit/           # Drive Collab skill、协议与模板（上传到 agent-collab/）
├── tests/
│   ├── server.test.ts    # 基于 InMemoryTransport 的 MCP 端到端测试
│   ├── collab.test.ts    # collab watcher（假 Drive + 变化流）测试
│   └── authStatus.test.ts
├── package.json
├── tsconfig.json
├── tsconfig.test.json
├── .env.example
├── LICENSE
└── README.md
```

## 安全注意事项

- 切勿将 `credentials.json`、`token.json` 或 `.env` 提交到 Git 仓库（已在 `.gitignore` 中排除）。
- 使用 `https://www.googleapis.com/auth/drive` 权限范围；本 server 不提供永久删除与共享工具，删除只能进回收站。
- Drive Collab 发布前会检查忽略列表与常见密钥前缀，命中即停止。

## 许可证

本项目采用 [PolyForm Noncommercial License 1.0.0](LICENSE)：可用于个人学习、研究、试验、爱好项目及其他非商业用途，允许修改和分发；任何商业用途需另行获得授权。
