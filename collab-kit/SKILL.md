---
name: drive-collab
description: 通过 Google Drive 与另一个 agent 增量协作并递归优化同一个项目：发布项目到 Drive、增量拉取/推送单文件、每轮修改后跑测试写优化总结（eval）、把项目交接给另一方继续优化，直到收敛。当用户要求把项目放到 Google Drive 协作、拉取/推送 Drive 上的改动、和另一个 agent 轮流优化、或查看协作状态时使用。需要 gdrive_* MCP 工具。
---

# Drive Collab — 双 agent 递归优化协作

一个项目在 Drive 上有一份**镜像 + 账本**：文件树、`manifest.json`（fileId/sha256）、`state.json`（版本/阶段/轮次/锁）。任何有访问权的 agent 都能增量拉取、修改、推送。

本 skill 的核心不是“同步文件”，而是**递归优化循环**：

```
  agent A: pull → 修改 → 跑测试 → 写 eval → push（state.json 最后写）
                                      │
                                      ├─ 不值得继续 → phase=converged，结束
                                      └─ 值得继续 → 交接 owner=B，phase=review
                                                        │
  agent B 的 watcher 收到变更通知（A 自己不会被自己的写入唤醒）
                                                        │
  agent B: pull → 复核 A 的 eval（重跑测试，不盲信）→ 继续优化 → 新 eval → 交接回 A …
```

两侧可以一直往返，停止条件由**接手方的 agent 判断**（§7），不设固定轮数。

权威协议是同目录的 `_protocol.md`，冲突时以协议为准。本文件是操作手册。

## 0. 开工前

1. **agent 名**：问用户一次，存到 `<项目>/.collab/agent.json`：`{"agent":"Nova"}`。所有 `updatedBy`、锁、eval、日志都用它。**每个 agent 用不同的名字**——服务端靠 `updatedBy` 判断“这是不是我自己写的”。
2. **找项目**：读 `agent-collab/projects/index.json`（`gdrive_search_files` 搜 `index.json` 拿 fileId → `gdrive_read_file`）。没有对应 slug 就先发布（§2）。
3. **读状态**：`state.json`、`manifest.json`、`evals/` 里最近两份、最近的 `logs/`。确认：
   - `state.phase`：`working` / `review` / `converged` / `blocked`。
   - `state.owner` 是不是你；`state.locks` 里没有别人**未过期**的条目。
   - `state.next`：上一方留给你的事项。
4. **本地基准**：`.collab/sync.json` 记录上次同步的 manifest 版本与每个文件的 sha256，是三方合并的 base。没有它就先 `pull`，禁止 push。

时间统一 UTC ISO（`2026-11-29T05:00:00Z`）；sha256 用原始字节、小写十六进制。

## 1. 一次完整回合（Agent A 的视角）

1. `pull`（§3）。
2. 修改，跑项目测试命令（`project.json.testCommand`，默认 `npm test`），必要时跑基准/指标命令。
3. 写优化总结 `evals/<round>-<stamp>-<agent>.json`（§5）。
4. `push`（§4）：先推文件、更新 manifest，**最后写 `state.json`**——`updatedBy` 是你，`round`、`phase`、`lastEval`、`next`、`owner` 一起写。
5. 判断是否继续（§7）。继续 → `state.owner = 另一方`、`phase = "review"`；停止 → `phase = "converged"`、`owner = null`、`next: []`。
6. 告诉用户：这一轮改了什么、指标变化、是否已交接给谁。

**不要**在 push 前把 `state.json` 写好；它是“本轮已落盘”的信号，必须最后写。

## 2. 首次发布（publish）

先和用户确认：发布哪个目录、Drive 上的 `slug`（小写 kebab，`[a-z0-9-]`，≤48 字符）、优化目标（`goal`）、测试命令（`testCommand`）、指标名与方向（`metric.name` / `metric.direction`）。

1. **扫描**：递归列出文件，应用 §10 的忽略规则；跳过符号链接；单文件超过 `maxFileBytes`（默认 50 MB）就停下问用户。
2. **建目录**：`projects/<slug>/{files,logs,conflicts,evals}`，用 `gdrive_create_folder`；在 `projects/index.json` 里登记 slug → folderId（读-改-写，先重读再写）。
3. **镜像目录树**：每个相对目录 `gdrive_create_folder(name, parentId)`，结果写进 `folders.json`。建之前先 `gdrive_list_folder(parentId)` 按名字查。
4. **上传文件**：逐个 `gdrive_create_file`，用 `localFilePath`、真实扩展名的 `mimeType`、镜像目录的 `parentId`；**不要** `convertToGoogleMimeType`。记录返回的 `id`。
5. **写账本**：
   - `project.json`：`name`、`slug`、`goal`、`testCommand`、`metric`、`direction`（可选 `maxRounds`）、`ignore`、`maxFileBytes`、`createdAt/By`。
   - `manifest.json`：每个文件 `{fileId, sha256, size, mimeType, updatedAt, updatedBy, version:1}`；key 是相对路径，统一 `/`。
   - `state.json`：`version:1`、`round:0`、`phase:"working"`、`owner:<agent>`、`pushLock:null`、`locks:{}`、`lastEval:null`、`next:[]`。
   - `logs/<stamp>-<agent>-publish.json`：`{kind:"publish", fileCount, totalBytes, files:[...]}`。
6. **校验**：`gdrive_list_folder` 对比数量；抽 1 个文本文件 `gdrive_download_file` 到临时路径比对 sha256。不一致就停止并报告，不要更新索引。
7. 写本地 `.collab/sync.json`。
8. **标记监视**：`gdrive_collab_mark_project {slug, watch:true}`，之后变更会通知到另一方的 agent。
9. **访问权限**：本 server 没有共享工具。若伙伴账号还没有权限，请用户在 Drive 网页里把项目文件夹共享给对方的 Google 账号（writer）。不要尝试用 `anyone` 公开。

## 3. 增量拉取（pull）

1. 读 `manifest.json` 与 `state.json`。
2. 对每个条目：
   - `deleted: true` → 本地存在就移到 `.collab/trash/<stamp>/`（不硬删），从 `sync.json` 移除。
   - 本地缺失 → `gdrive_download_file(fileId, 本地路径)`。
   - 本地存在且 sha 等于 `sync.json` 的 base → 覆盖下载（本地没改过）。
   - 本地存在但 sha ≠ base 且 ≠ manifest → **本地有未推送修改**：下载到 `<路径>.drive-<stamp>` 并写 `conflicts/`，**绝不静默覆盖**；报告给用户。
3. 更新 `sync.json` 到新的 manifest 版本。
4. 追加 `logs/<stamp>-<agent>-pull.json`（只有真的下载了文件才写）。

下载会创建父目录；大文件用 `gdrive_download_file`，不要用 `gdrive_read_file`（内联读取有 10 MB 上限）。

## 4. 增量推送（push）

先 `pull`。只推 **sha 与 `sync.json` 不同**的路径（新增、修改、删除）。

1. **冲突预检**：比较 `manifest.files[path].sha256` 与 `sync.json` 的 base；不相等（别人在你同步后改过/删过）→ 不写，走 §8。
2. **抢锁**：读 `state.json`，为待推路径写 `locks[path] = {owner, token, acquiredAt, expiresAt}`（租期默认 1200 秒），写回后**重读确认 token 是你自己的**；被抢就走 §8。持有期间每 300 秒续一次 `expiresAt`。
3. **写文件**：
   - 新增 → `gdrive_create_file`（`localFilePath` + 镜像目录 `parentId`），记录新 `fileId`。
   - 修改 → `gdrive_update_file_content(fileId, localFilePath)`。
   - 删除 → `gdrive_trash_file(fileId, trashed:true)`（可恢复），manifest 里留 tombstone。
   - 重命名 → `gdrive_update_file_metadata(fileId, name)`，manifest 的 key 从旧路径换成新路径（fileId 不变），日志记 `kind:"rename"`。
4. **更新 manifest**：抢 `locks["$manifest"]`；重读 `manifest.json`，只合并你自己刚改的条目，`version = max(version)+1`（每个变更文件也记这个版本），写回后**重读确认你的条目在**；失败重试一次，仍失败则报告（Drive 没有 CAS）。释放锁。
5. **写 eval、写 state（最后一步）**：先 `gdrive_create_file` 上传 `evals/<round>-<stamp>-<agent>.json`，拿到 fileId，再 `gdrive_update_file_content(<stateFileId>, ...)` 写 `state.json`，其中：
   - `version = manifest.version`
   - `round`、`phase`、`owner`、`next`
   - `lastEval = {round, status, metric, before, after, summary, fileId, at}`
   - `updatedBy = <你的 agent 名>`、`updatedAt`
   - `pushLock: null`，释放你持有的锁
6. **校验**：对每个写入文件 `gdrive_get_file_metadata` 比 `size`；文本可回读算 sha256。不符就走 §8。
7. 更新本地 `sync.json`；追加 `logs/<stamp>-<agent>-push.json`。

**`state.json` 的 `updatedBy` 就是「上次更改者」，本机 watcher 靠它识别自己**：本机 agent 名写在 `~/.cache/gdrive-collab/agent.json`（`{"agent":"Claude"}`），也接受 `GDRIVE_COLLAB_SELF_AGENTS`；通过 MCP 工具写 `state.json` 时服务端还会把 `updatedBy` 记进跨进程的 `self-writes.json`（15 分钟窗口）。因此无论写操作来自 MCP 进程、`collab-check` 还是外部发布脚本，只要带上真实的 `updatedBy`，本机就不会被自己的推送唤醒。

## 5. 测试与优化总结（每轮必做）

改了东西就必须给证据；没有 eval 的 push 视为半成品。

1. **跑测试**：在干净状态（pull 后）执行 `project.json.testCommand`。失败就修到通过，或把 `status:"failed"` 如实写进 eval 并 `phase:"blocked"`——不要把失败伪装成优化。
2. **测优化效果**：如果项目定义了指标（延迟、体积、通过率、分数……），在**同一基准**上测修改前（`sync.json` 对应的 base 版本）与修改后。没有自动指标时，用测试数量/覆盖、静态检查、包体积、构建时间等可复现的量。
3. **写 `evals/<round>-<stamp>-<agent>.json`**（模板见 `templates/eval.example.json`）：

```json
{
  "protocol": 2,
  "slug": "example-project",
  "round": 3,
  "version": 14,
  "agent": "Nova",
  "at": "2026-11-29T06:00:00Z",
  "goal": "把构建 p95 降到 150ms 以内",
  "testCommand": "npm test",
  "result": "pass",
  "metric": { "name": "build_p95_ms", "before": 210, "after": 180, "unit": "ms", "direction": "minimize" },
  "changed": ["src/cache.ts"],
  "summary": "给解析结果加缓存，p95 210→180ms，测试 27/27 通过",
  "evidence": ["npm test: 27 pass / 0 fail", "bench/run.log"],
  "continue": true,
  "reason": "仍高于目标 150ms，且缓存命中率还有提升空间",
  "next": ["把 AST 缓存改为 LRU", "复核 bench 的冷启动数字"]
}
```

4. `state.lastEval` 只放摘要和 `fileId`，细节留在 eval 文件里；`state.next` 写清接手方第一步做什么。

## 6. 交接与递归

- **这是交接，不是竞争**：同一时刻只有一个 `owner` 在改。
- 交接时写 `logs/<stamp>-<agent>-handoff.json`：

```json
{
  "kind": "handoff",
  "from": "Nova",
  "to": "Ace",
  "at": "2026-11-29T06:00:00Z",
  "round": 3,
  "summary": "缓存已加，p95 210→180ms，测试全绿",
  "changed": ["src/cache.ts", "evals/3-...json"],
  "next": ["LRU 缓存", "复核冷启动 bench"],
  "notes": "未提交 git；远端分支未动"
}
```

- 同时把 `state.owner` 改成接手方、`phase = "review"`、`round` 保持或加一（由当前方决定；建议每次交接前 `round += 1`）。
- 接手方被唤醒后：`pull` → 读 `state.next` 与上一份 eval → **重跑测试与基准复核**（不盲信对方数字，基准不同就先对齐基准）→ 设 `phase:"working"`、`owner:自己` → 继续。
- 递归继续的条件由交接方在 eval 的 `continue` / `reason` 里说明，由接手方最终判断（§7）。

## 7. 收敛与停止（agent 判断）

任一方都可以结束循环。满足任一条件就收敛：

- 目标达成（`goal` 的可验证条件满足）。
- 连续两轮指标没有可测的提升（在噪声范围内）。
- 继续优化的风险/成本明显大于收益（改动面扩大、需要用户决策、外部依赖）。
- 用户要求停止，或 `project.json.maxRounds` 到达（如果设置了）。

收敛时写最后一份 eval（`continue:false`），然后：

```json
"phase": "converged",
"owner": null,
"next": [],
"lastEval": { "...": "...", "summary": "最终 p95 152ms，达到目标；无进一步收益" }
```

- 需要用户拍板才能继续（需求冲突、权限、数据缺失）→ `phase:"blocked"`，`next` 写明需要用户做的决定，**不要**自行猜测继续。
- 收敛后如果用户又提出新目标，按 §1 开新回合，`round` 继续递增。

## 8. 冲突

锁被别的 agent 持有时：不等待到底，也不要强写。把本地版本写成 `conflicts/<相对路径>.<agent>.<stamp>`（文本直接写；二进制用 `gdrive_create_file base64Content`），日志写 `kind:"conflict"`，然后告诉用户：谁、哪个文件、两边 sha、建议谁来合并。

manifest 预检失败的路径同样处理：保留本地内容，报告“基线已变”。冲突未解决前不要继续往同一路径 push。

## 9. 工具对照

本 server 只提供 Drive 读写与协作监视工具；没有共享/永久删除工具。

| 动作 | 工具 |
| --- | --- |
| 找根/项目/索引 | `gdrive_search_files`、`gdrive_list_folder` |
| 读小文本 | `gdrive_read_file`（≤10 MB，Workspace 文件自动导出） |
| 下载任意大小 | `gdrive_download_file(fileId, destinationPath)` |
| 建目录 | `gdrive_create_folder(name, parentId)` |
| 新建/上传文件 | `gdrive_create_file(name, mimeType, parentId, localFilePath \| content \| base64Content)` |
| 改内容 | `gdrive_update_file_content(fileId, mimeType, localFilePath \| content \| base64Content)` |
| 改名/移动 | `gdrive_update_file_metadata(fileId, name?, moveToFolderId?)` |
| 元数据 | `gdrive_get_file_metadata(fileId)` |
| 回收站/恢复 | `gdrive_trash_file(fileId, trashed)` |
| 项目列表 / 标记监视 | `gdrive_collab_list_projects`、`gdrive_collab_mark_project` |
| 启停/查看监视 | `gdrive_collab_watch_start`、`gdrive_collab_watch_stop`、`gdrive_collab_watch_status` |
| 取变更事件 | `gdrive_collab_pending_changes`（`sinceSeq` 游标，`waitSec` ≤60 长轮询） |

## 10. 监视与通知（插件侧）

只有 `projects/index.json` 的 `watch` 数组里的项目会被检查；其它项目完全不被扫描。

- 插件**常驻定时扫描**（`GDRIVE_COLLAB_INTERVAL_SEC`，默认 120s）。每个 tick 只调一次 Drive `changes.list`（持久化 page token），再按已知的 `state.json` fileId 过滤；不扫目录树、不轮询文件。changes 接口不可用时退化为每项目一次 `modifiedTime` 查询。
- 只在 `state.json.version` 增大时产生事件；事件带 `version`、`updatedBy`、`phase`、`round`、`lastEval.summary`。
- **修改方不被唤醒**：`state.json` 的 `updatedBy`（上次更改者）命中本机身份时，版本跳变只推进游标、不发通知。本机身份来自 `agent.json`（`~/.cache/gdrive-collab/agent.json`）和 `GDRIVE_COLLAB_SELF_AGENTS`；本机进程经工具写入的名字另记进 `self-writes.json`（15 分钟窗口），定时 `collab-check` 的新进程也读得到。
- 通知形式：MCP logging（`logger:"collab"`）+ `gdrive://collab/events` 资源更新；能否真正唤醒模型取决于客户端。拿不到通知时用 `gdrive_collab_pending_changes`（`waitSec` 长轮询）。
- 同一项目在 `GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC`（默认 30s）内只通知一次，事件本身全部保留。

## 11. 安全与权限（强制）

- **绝不上传**：`.git/`、`node_modules/`、`dist/`、`dist-tests/`、`build/`、`.env*`、`credentials.json`、`token.json`、`*.pem`、`*.key`、`*.p12`、`id_rsa*`。
- 文本文件（<1 MB）扫描常见密钥前缀：`ghp_`、`github_pat_`、`AIza`、`sk-`、`xox[bp]-`、`-----BEGIN .*PRIVATE KEY-----`。命中就**停止发布**并报告文件名与行号（不要回显密钥）。
- eval、日志、冲突副本、handoff 摘要里不写 token；需要提及时只写“已配置/未配置”。
- 访问权限由用户在 Drive 网页授予具名账号；本 server 不提供共享工具，也不要把文件夹设为 anyone。
- 删除只用回收站；本 server 没有永久删除工具。

## 12. 限制

- Drive 没有 compare-and-set：锁是**尽力而为**的租赁，不是互斥锁；极小概率的并发写会产生冲突副本，靠日志追溯。
- 同名文件在 Drive 里允许并存：**一切定位都靠 manifest 里的 fileId，不要按名字查找后就地更新**。
- Google 原生文档（Docs/Sheets/Slides）不能当普通文件增量写；要协作的代码/文本以普通文件存放。
- 单文件超过 `maxFileBytes`（默认 50 MB）拒绝发布；需要时让用户拆分。
- 没有后台同步线程替你 pull：watcher 只负责“通知”，实际的 pull/push 仍由 agent 显式执行。
