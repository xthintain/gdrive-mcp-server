# patch-relay 发送端工具包 v2

给**不能访问 GitHub**的机器用：把本地提交打包成补丁，经 Google Drive 中转，由另一台机器校验、测试并推送到 GitHub。

v2 增加两件事：每个提交带一份两边都能写的 `status.json`（进度可见），接收端在终态写 `feedback.md`（成功/失败的明确回执），所以这台机器随时能回答"到哪了、成不成、报什么错"。

另外**新项目**不走补丁：没有可用的 base，初始提交还会变成一个巨大的 patch。新项目用 **seed**——把完整历史打成 bundle，接收端建仓库、跑测试、推送。

```
sender/
  SKILL.md                  Claude skill（发送端专用）
  README.md                 本文件
  scripts/relay-pack.sh     补丁打包：判定模式、算 SHA256、生成 manifest 和初始 status.json
  scripts/relay-seed.sh     新项目打包：全历史 bundle + manifest + status
  scripts/relay-status.mjs  状态脚本：追加事件 / 查看当前状态
  _protocol.md              完整协议 v2（与 Drive 根目录同源）
```

## 一、装到远端机器

### 1. Skill 与脚本

```bash
# Linux / macOS
mkdir -p ~/.claude/skills/patch-relay/scripts
cp SKILL.md ~/.claude/skills/patch-relay/
cp scripts/relay-pack.sh scripts/relay-seed.sh scripts/relay-status.mjs ~/.claude/skills/patch-relay/scripts/
chmod +x ~/.claude/skills/patch-relay/scripts/*.sh
```

```powershell
# Windows
$dst = "$env:USERPROFILE\.claude\skills\patch-relay"
New-Item -ItemType Directory -Force "$dst\scripts" | Out-Null
Copy-Item SKILL.md $dst
Copy-Item .\scripts\relay-pack.sh, .\scripts\relay-seed.sh, .\scripts\relay-status.mjs "$dst\scripts"
```

Claude 下次启动即可按"推不了 GitHub / 用 Drive 中转 / 我的提交到哪了"这类话触发它，也可以用 `/patch-relay` 直接调用。

### 2. MCP server

远端需要能跑这个 Google Drive MCP server（Node ≥ 18）：

```bash
git clone <本仓库> gdrive-mcp-server   # 如果没有 git，直接拷贝整个目录
cd gdrive-mcp-server
npm install --registry https://registry.npmmirror.com
npm run build
```

### 3. 凭证

从当前这台已授权的机器拷贝两个文件过去：

| 文件 | 来源 |
| --- | --- |
| `credentials.json` | 项目根目录（OAuth 桌面客户端 JSON） |
| `token.json` | `~/.config/gdrive-mcp/token.json` |

放到远端后注册 MCP（二选一）：

```bash
# Claude Code CLI
claude mcp add google-drive -s user \
  -e GDRIVE_CREDENTIALS_PATH=/abs/path/credentials.json \
  -e GDRIVE_TOKEN_PATH=/abs/path/token.json \
  -- node /abs/path/gdrive-mcp-server/dist/index.js
```

```json
// Claude Desktop 的 claude_desktop_config.json
{
  "mcpServers": {
    "google-drive": {
      "command": "node",
      "args": ["/abs/path/gdrive-mcp-server/dist/index.js"],
      "env": {
        "GDRIVE_CREDENTIALS_PATH": "/abs/path/credentials.json",
        "GDRIVE_TOKEN_PATH": "/abs/path/token.json"
      }
    }
  }
}
```

> ⚠️ External + Testing 的 OAuth 应用，refresh token 约 **7 天**过期。到期后工具会报 `invalid_grant`：在任意一台有浏览器的机器上跑 `npm run auth`，把新的 `token.json` 同步到远端。可以先用 `node dist/index.js auth-status` 看剩余天数。

## 二、用

### 发

对 Claude 说：

> 把 `origin/main..HEAD` 这些提交通过 patch-relay 发出去，base 用 `origin/main`

它会做预检、判定模式、打包、上传、写 `uploaded` 状态，并回报 Drive 路径。

不想用 Claude 也可以手动打包：

```bash
bash scripts/relay-pack.sh origin/main
# 或指定输出目录 / 强制模式
bash scripts/relay-pack.sh origin/main ./relay-out series
```

输出形如：

```
mode:        series
submission:  series_20261126T081500Z_a1b2c3d_gdrive-mcp-server
local path:  ./relay-out/series_...
drive path:  patch-relay/gdrive-mcp-server/inbox/series_...
repo slug:   gdrive-mcp-server
branch:      main
base:        a1b2c3d4...（完整 SHA）
baseTree:    <40 hex>   （接收端在 SHA 不同时按树匹配）
head:        7c9d0e1f...
headTree:    9f8e7d6c...
commits:     2 (merges: 0)
status:      series_... (state: packaged)
```

然后把 `relay-out/` 里的东西（**包括 `status.json`**）用 google-drive 工具上传到上面那条 Drive 路径，`localFilePath` 传本地路径；上传完再记一条 `uploaded`：

```bash
node scripts/relay-status.mjs relay-out/series_... sender uploaded "4 files, 127KB, sha256 self-checked"
```

把更新后的 `status.json` 覆盖上传回同一目录。

### 新项目建仓（seed）

远端有一个还没有推到 GitHub 的项目：

> 把这个项目通过 patch-relay 传到 GitHub，仓库叫 xxx，private

Claude 会用 `scripts/relay-seed.sh` 打**全历史** bundle，上传 `repo.bundle` + `manifest.json` + `status.json`；接收端校验 bundle、clone、跑测试后建仓推送。人工/Claude 接收端会在建仓前和你确认仓库名与可见性；**自动微服务不会**——它按接收端 `relay.config.json` 的 `repos` 条目执行。

上传前请确认接收端已配好（否则会自动停在 `needs_human`，而且 `needs_human` 是终态，补配置不会让它自己重跑）：

1. `repos` key = Drive 里的父文件夹名（`<owner>-<repo>` 全小写，大小写敏感），条目带 `"owner": "<GitHub 账号>"`；
2. 允许建仓：`allowRepoCreate: true` 或 `GDRIVE_RELAY_ALLOW_REPO_CREATE=1`；
3. 有 git token：`GDRIVE_RELAY_GIT_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`。

手动等价：

```bash
bash scripts/relay-seed.sh ./relay-out my-new-project private acme-my-new-project
# → seed_<stamp>_my-new-project/{repo.bundle, manifest.json, status.json}
# 第 4 个参数是父文件夹名（接收端 relay.config.json 的 key）；省略时从 origin 推导
```

脚本会直接拒绝：使用 git-lfs 的仓库（bundle 只带指针）、bundle > 2 GB、跟踪了 `.env` / `credentials.json` / 私钥文件、命中硬编码密钥。历史过大或含 LFS 时改用快照：

```bash
git archive --format=tar.gz -o project.tar.gz HEAD
```

快照**会丢失全部历史**，接收端只能 `git init` + 一次 initial commit，只在 bundle 不可行时使用。

判断顺序：GitHub 上没有这个仓库 → seed；仓库存在但是空的 → seed；仓库有提交 → 补丁（quick / series / bundle）。

**seed 只用一次。** 仓库建好之后，后续更新都是增量补丁：base 用上一次成功提交的 head（本地存在即可），`relay-pack.sh` 会在 manifest 里同时写 `baseCommit` 与 `baseTree`，接收端只要**提交或树**有一项与 `origin/<branch>` 一致就接受——接收端的 `git am` 会把提交 ID 改掉，内容不变。先把上一批 `relay/<stamp>-auto` 合进主线，再发下一批，否则下一批的 base 树对不上。quick 记录不了 baseTree（看不到 GitHub 时脚本自动改用 series），bundle 的 base 提交必须已存在于接收端仓库（收到过 `git am` 批次之后就不再成立，含合并提交时先压平历史再发 series）。

没有 `origin` 的仓库（典型是 seed 出来的新项目），发补丁前必须让脚本知道 Drive 父文件夹名：`RELAY_REPO_SLUG=<owner>-<repo> bash scripts/relay-pack.sh ...`。脚本从目录名猜出的 slug 多半和 seed 用的不一致，会传到一个接收端没配置的文件夹。

### 查进度 / 读反馈

> 我那个提交成功了吗？报什么错？

Claude 会在 `inbox/` 按名字找，找不到再去 `applied/`、`rejected/`，读 `status.json` + `feedback.md`，然后这样回你：

```
提交:   series_20261127T015933Z_babf97f_main
状态:   applied
时间:   2026-11-27T02:24:02Z
结果:   d3d8845 → refs/heads/relay/20261127T015933Z-main（需要开 PR）
错误:   —
下一步: 在 GitHub 上开 PR 或本地合并
```

被拒时会是：

```
状态:   rejected
错误:   base_moved：期望 babf97f，实际 2cabe39
下一步: git fetch 后 rebase 到最新 origin/main，用新 stamp 重发
```

自动接收端做不到时会停在 `needs_human`（提交仍留在 `inbox/`）：

```
状态:   needs_human
原因:   push_disabled（自动化已应用并测试，只是没开自动推送）
下一步: 按 feedback.md 里的命令在接收机推送，或让接收机开启 GDRIVE_RELAY_PUSH
```

也可以直接命令行看：

```bash
node scripts/relay-status.mjs relay-out/series_... show
```

## 三、状态与反馈

`status.json` 只追加事件，两边各写自己那一半：

| 状态 | 谁写 | 含义 |
| --- | --- | --- |
| `packaged` | 发送端 | 已打包，未上传 |
| `uploaded` | 发送端 | 已上传并核对大小 |
| `received` | 接收端 | 已被认领 |
| `verified` | 接收端 | sha256 / 基线 / 树哈希通过 |
| `tested` | 接收端 | 测试跑完（含通过/失败数） |
| `pushed` | 接收端 | 已推送（commit + ref） |
| `applied` | 接收端 | 终态：已推送并归档 |
| `rejected` | 接收端 | 终态：未推送，原因见 feedback |
| `needs_human` | 接收端 | 终态：自动接收端做不完，命令见 feedback.md，提交留在 inbox/ |
| `acknowledged` | 发送端 | 已把结果告诉用户 |
| `resend_requested` | 发送端 | 用户决定新 stamp 重发 |

- 发送端只能写 `packaged` / `uploaded` / `acknowledged` / `resend_requested`。
- 终态之后接收端不再写；发送端只能补 `acknowledged` / `resend_requested`。
- `feedback.md` 是接收端在终态写给"人"的：成功写 commit/ref、测试结果、要不要开 PR；失败写 reason、期望 vs 实际、下一步怎么做。

## 四、打包前的硬性要求

- **工作区必须干净**：`git status --porcelain` 为空。未提交改动不会进补丁，脚本会直接拒绝。
- **base 必须是接收端上一次成功应用的内容**：`origin/<branch>` 等于 `baseCommit`，**或**它的树等于 `baseTree`（脚本自动写入），否则整单拒收（`base_moved`）。看不到 GitHub 时就用上次发送的 head，不要用 `HEAD^` 猜。
- **含合并提交必须用 bundle**：脚本会自动判定；`git format-patch` 会丢失合并语义。
- **二进制改动靠 `--binary`**：脚本已带，手工执行时别漏。
- **补丁里不能有密钥**：上传前扫一眼 diff，Drive 虽然是私有的，但补丁是明文源码。
- **新项目不要硬凑 base**：GitHub 上还没有仓库（或仓库为空）时用 seed，补丁没有落点；seed 的包同样会被 Drive 明文保存，密钥检查更严格——脚本会扫描全部跟踪文件。
- **seed 的仓库名/可见性先问用户**：manifest 里只是建议，接收端建仓前还会再确认一次。

## 五、接收端会核验什么

| 检查 | 依据 |
| --- | --- |
| 文件完整性 | manifest 里的 `sha256` |
| 基线正确 | `origin/<branch>` 等于 `baseCommit`，或它的树等于 `baseTree`（接收端的 `git am` 会改提交 ID，内容不变；仅 series，bundle 由 `git bundle verify` 校验） |
| 内容还原 | `git am --3way` 后 `HEAD^{tree}` 必须等于 `headTree` |
| 可合并性 | 接收端重跑测试后才推送 |

任何一项不通过，整单进 `rejected/` 并附 `reject.json` 和 `feedback.md`；修正后要用**新的 stamp** 重发，旧单不会自动重试。

接收端如果运行 `gdrive-mcp-server` 的 relay 微服务，以上检查、应用、测试、推送都会自动完成（插件模式下随 MCP 请求唤醒，使用中默认每 60 秒检查一次，空闲 5 分钟自动挂起）。自动化无法完成的（缺仓库配置、没有 token、关闭了自动推送/建仓等）会写成 `needs_human`：提交留在 `inbox/`，同目录里有 `feedback.md`、`needs-human.json` 和脱敏后的 `automation.log`（自动化实际跑过命令时才有），照着 `feedback.md` 的命令人工补齐即可。

## 六、安装包内容

`patch-relay-sender.zip` 与目录结构一致，解压后用上面的安装命令把 `SKILL.md` 和两个脚本放进 skill 目录。
