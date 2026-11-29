# Drive Collab Protocol v2

两个（或多个）agent 通过一个 Google Drive 文件夹协作同一份项目目录，**增量**读写，并按“修改 → 测试 → 优化总结 → 交接 → 另一方继续”的循环递归优化。协议只依赖 Drive 文件操作（本仓库的 `gdrive_*` MCP 工具即可完整实现），不依赖 git、GitHub 或任何服务器。

角色：

- **publisher**：首次把项目目录发布到 Drive，建立 manifest、目录树与优化目标。
- **owner**：当前持球方，唯一主动修改项目的一方；交接时切换。
- **reader**：只读权限，只能 pull，用于审阅或取用。

同一项目同一时刻只有一个 owner；其他 agent 可以 pull，但不要 push。冲突靠 §8 的租赁锁与 §7 的三方比对降低；Drive 没有 compare-and-set，协议不承诺强一致。

## 1. 标识与时间

- `slug`：`[a-z0-9-]{1,48}`，与 `projects/` 下的文件夹名完全一致（大小写敏感）。
- `agent`：人类可读的稳定名字（`Nova`、`Ace`……），由使用者指定；同一台机器把名字存进项目本地 `.collab/agent.json`。不同 agent 必须用不同名字——服务端靠 `state.updatedBy` 判断某次写入是否来自本进程。
- `stamp`：UTC `YYYYMMDDTHHMMSSZ`。
- 时间戳：UTC ISO 8601 `YYYY-MM-DDTHH:MM:SSZ`。
- `sha256`：文件原始字节的小写十六进制摘要。
- 相对路径：统一 `/` 分隔，不带前导 `./`，不允许 `..` 或绝对路径。

## 2. Drive 布局

```
agent-collab/
  _protocol.md
  SKILL.md
  templates/
    project.example.json
    state.example.json
    manifest.example.json
    sync.example.json
    eval.example.json
  projects/
    index.json                       { "protocol": 2, "projects": { "<slug>": "<folderId>" }, "watch": ["<slug>"] }
    <slug>/
      project.json                   目标、测试命令、指标、忽略规则
      state.json                     版本、轮次、阶段、owner、锁、上一轮 eval 摘要
      manifest.json                  每个文件的 fileId / sha256 / 版本
      folders.json                   { "<rel-dir>": "<folderId>", "": "<projectFolderId>" }
      files/                         与项目树同构
      evals/                         每轮优化总结（证据）
      logs/<stamp>-<agent>-<kind>.json   只追加的事件
      conflicts/<rel-path>.<agent>.<stamp>
```

`projects/index.json` 是入口索引：agent 先读它找到项目 folderId；写入时读-改-写并合并（绝不整体覆盖别人的登记）。索引丢失时退回 `gdrive_search_files` 按名字找 `projects/<slug>`。

`watch` 是**被插件的变更监视器轮询的项目 slug 列表**（§17）。缺省或缺失表示没有项目被监视；只有在这里登记的项目才会产生变更通知。标记/取消标记用 `gdrive_collab_mark_project`，写入方仍是读-改-写，只动 `watch` 数组。

## 3. project.json

```json
{
  "protocol": 2,
  "name": "gdrive-mcp-server",
  "slug": "gdrive-mcp-server",
  "createdAt": "2026-11-29T05:00:00Z",
  "createdBy": "Nova",
  "goal": "把构建 p95 降到 150ms 以内",
  "testCommand": "npm test",
  "metric": { "name": "build_p95_ms", "unit": "ms", "direction": "minimize" },
  "maxRounds": null,
  "ignore": [".git", "node_modules", "dist", "dist-tests", ".env", ".env.*",
             "credentials.json", "token.json", "*.pem", "*.key", "*.p12"],
  "maxFileBytes": 52428800,
  "agents": { "Nova": { "firstSeen": "2026-11-29T05:00:00Z", "lastSeen": "2026-11-29T05:10:00Z" } }
}
```

- `goal` 必须可验证；`testCommand` 是接手方复核时默认执行的命令；`metric.direction` 为 `minimize|maximize`（或 `null` 表示无单一指标）。
- `maxRounds` 可选，仅作为用户侧的硬上限；递归的主要停止条件是 agent 判断（§6.4）。
- `ignore` 在上面的默认集合基础上追加；实现方必须始终保留默认集合中的敏感项。`agents` 是可选的存在性记录，不承担锁语义。

## 4. folders.json

```json
{ "": "<projectFolderId>", "src": "<id>", "src/auth": "<id>" }
```

key 是相对目录（项目根为空串）。创建目录前先查本表；缺失时 `gdrive_list_folder(parentId)` 按名字解析，仍不存在才建。**永不**仅凭名字在没有父目录限定的情况下搜索文件夹。

## 5. state.json

```json
{
  "protocol": 2,
  "version": 14,
  "round": 3,
  "phase": "review",
  "updatedAt": "2026-11-29T06:00:00Z",
  "updatedBy": "Nova",
  "owner": "Ace",
  "ownerUpdatedAt": "2026-11-29T06:00:00Z",
  "next": ["把 AST 缓存改为 LRU", "复核冷启动 bench"],
  "lastEval": {
    "round": 3,
    "status": "improved",
    "metric": "build_p95_ms",
    "before": 210,
    "after": 180,
    "summary": "给解析结果加缓存，p95 210→180ms",
    "fileId": "1Eval…",
    "at": "2026-11-29T06:00:00Z"
  },
  "handoff": { "from": "Nova", "to": "Ace", "at": "2026-11-29T06:00:00Z" },
  "pushLock": null,
  "locks": {}
}
```

- `version` 与 `manifest.version` 相同，每次成功 push 加一。
- `round` 是优化轮次；开始一轮或交接时递增。publish 时为 0。
- `phase` ∈ `working`（owner 正在改）、`review`（已交接，等另一方复核/继续）、`converged`（结束）、`blocked`（需要用户决策）。
- `owner` 是当前持球方（建议性，不阻止 pull，但其他 agent 不应在非自己持球时 push）。
- `next` 是给接手方的第一步清单；`lastEval` 只放摘要 + eval 文件 fileId，细节在 `evals/`。
- `locks` 与 `pushLock` 是租赁锁，见 §8。
- **`state.json` 永远最后写**：它是“本轮已落盘”的信号，watcher 看到新 version 时对应文件与 manifest 必须已经写好。
- 写入一律“重读 → 只改自己的键 → 写回 → 重读确认”；并发时以后写者合并前者的条目。

## 6. 递归优化循环

### 6.1 一轮的定义

一个**回合（round）** = 从 pull 开始，到写出新 eval、推送文件、最后写 `state.json` 并把 owner 交给另一方（或收敛）为止。

### 6.2 修改方必须提供 eval

每轮必须产出 `evals/<round>-<stamp>-<agent>.json`（模板 `templates/eval.example.json`）：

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
  "reason": "仍高于目标 150ms，缓存命中率还有提升空间",
  "next": ["把 AST 缓存改为 LRU", "复核冷启动数字"]
}
```

规则：

- `result` ∈ `pass|fail`；`fail` 时 `continue` 必须为 `false` 且 `phase` 至少为 `blocked`（或修复后重新提交一轮）。
- `metric.before` 在本轮 base（`sync.json` 对应版本）上测，`after` 在修改后测，**同一基准、同一命令**。
- 没有单一指标时 `metric` 可为 `null`，但 `evidence` 必须给出可复核的量化证据（测试数、体积、构建时间、覆盖率……）。
- 不允许只写“已优化”而没有数字或证据。

### 6.3 交接

推送完成后，修改方在 `state.json` 里写：

```json
"owner": "<另一方>",
"phase": "review",
"next": ["..."],
"handoff": { "from": "Nova", "to": "Ace", "at": "..." }
```

并追加 `logs/<stamp>-<agent>-handoff.json`（`kind:"handoff"`，含 summary/changed/next/notes）。`owner` 为空且 `phase:"review"` 表示等任何有权限的 agent 接手。

### 6.4 接手方的职责与停止判断

接手方被变更通知唤醒后：

1. pull；核对 `state.next` 与上一份 eval。
2. **重跑测试与指标**复核对方的结论；基准不一致时先对齐基准，再决定是否接受 `before/after`。
3. 认可则设 `phase:"working"`、`owner:自己`，开始下一轮；不认可则在 eval 中写明分歧并先修基准。

停止（收敛）由当前持球方判断，建议满足任一条即停止：

- `goal` 的可验证条件已满足。
- 连续两轮指标提升在噪声范围内。
- 继续优化的风险/成本明显大于收益（改动面扩大、需要用户决策、外部依赖）。
- 用户要求停止，或达到 `project.json.maxRounds`。

收敛时写最终 eval（`continue:false`），`state.phase:"converged"`、`owner:null`、`next:[]`。需要用户拍板才能继续时用 `phase:"blocked"`，`next` 写明要用户决定的事项。

## 7. 本地基准与三方比对

本地 `<项目>/.collab/sync.json`：

```json
{
  "protocol": 2,
  "slug": "gdrive-mcp-server",
  "manifestVersion": 14,
  "files": { "src/auth/oauth.ts": "9f2c…", "README.md": "aa11…" }
}
```

它记录“上次成功同步时，我们看到的每个文件 sha”。判定：

| 本地 sha | base（sync） | manifest 远端 | 含义 | 动作 |
| --- | --- | --- | --- | --- |
| 不存在 | 有 | 有 | 本地删除，远端未变 | 可推送删除 |
| 有 | 不存在 | 不存在 | 新文件 | 可推送新增 |
| ≠base | =base | =base | 本地修改 | 可推送修改 |
| =base | =base | ≠base | 远端修改 | pull 覆盖 |
| ≠base | =base | ≠base | 远端也改了 | **冲突**，见 §9 |
| 存在 | 有 | tombstone | 远端删除 | 冲突（除非本地 =base，则接受删除） |

没有 `sync.json` 时禁止 push；先完整 pull 建立基准。publish 结束时必须写出 `sync.json`。

## 8. 租赁锁（尽力而为）

Claim（对路径 P）：

1. 重读 `state.json`。
2. 若 `locks[P]` 存在且 `expiresAt > now` 且 `owner != me` → 失败，退避。
3. 写入 `locks[P] = {owner:me, token:<随机 16 字节 hex>, acquiredAt:now, expiresAt:now+ttl}`（ttl 默认 1200s），写回。
4. 重读确认 `locks[P].token` 是本轮 token；不是则视为失败（别人后写覆盖了你）。

Heartbeat：持锁期间每 300s 重读 → 仅在 token 仍属自己时延后 `expiresAt`。

Release：重读，仅当 token 匹配才删除条目，写回。

`$manifest` 锁（或 `pushLock`）覆盖 manifest 的“重读 → 合并 → 写回 → 确认”整段，持有时间应只有几秒。锁是协作提示，不是内核互斥；Drive 无 CAS，任何实现都必须接受极小概率的覆盖并由 §9 兜底。

## 9. 冲突

触发：锁被未过期的他人持有；或 §7 判定为冲突；或 manifest 写回确认失败两次。

处理：

- 本地版本写成 `conflicts/<rel-path>.<agent>.<stamp>`（文本直接 `gdrive_create_file` + `content`，二进制用 `base64Content`）。
- 追加 `logs/<stamp>-<agent>-conflict.json`：路径、双方 sha、持有者、时间、建议的合并人。
- 绝不覆盖远端、绝不静默丢弃本地；由用户或指定 agent 合并后再次 push。
- 冲突解决后更新的 manifest 与 `sync.json` 由合并者写入。

## 10. manifest.json

```json
{
  "protocol": 2,
  "version": 14,
  "generatedAt": "2026-11-29T06:00:00Z",
  "generatedBy": "Nova",
  "files": {
    "src/cache.ts": {
      "fileId": "1AbC…",
      "sha256": "9f2c…",
      "size": 12345,
      "mimeType": "text/typescript",
      "updatedAt": "2026-11-29T05:59:40Z",
      "updatedBy": "Nova",
      "version": 14
    },
    "legacy/old.ts": {
      "fileId": "1XyZ…",
      "deleted": true,
      "deletedAt": "2026-11-29T06:00:00Z",
      "deletedBy": "Nova",
      "version": 14
    }
  }
}
```

规则：

- `fileId` 是唯一权威定位方式；Drive 允许同名并存，禁止按名字就地更新。
- tombstone（`deleted:true`）保留 `fileId` 与最后一次 `sha256`（可选），便于恢复与审计；对应文件在 Drive 上已移入回收站。
- 每个条目 `version` 是它最后一次变更时的 manifest 版本。
- 版本号单调递增；两个 agent 同时更新时以重读后 `max+1` 为准。

## 11. 日志事件

一个事件一个文件，只追加、不修改历史。`kind` 取值：

| kind | 触发 | 必填字段 |
| --- | --- | --- |
| `publish` | 首次发布 | fileCount, totalBytes, files[] |
| `pull` | 实际下载了文件 | files[]（path, sha, bytes） |
| `push` | 成功推送 | manifestVersion, files[]（path, sha, bytes, op） |
| `eval` | 一轮测试总结 | round, result, metric, summary, evalFileId |
| `handoff` | 交接 | from, to, round, summary, changed[], next[], notes |
| `delete` | 回收站删除 | path, fileId |
| `rename` | 改名 | from, to, fileId |
| `conflict` | 冲突 | path, localSha, remoteSha, holder |
| `note` | 人工备注 | summary |

`op` ∈ `create|update|delete|rename`。日志内容同样经过脱敏（不写 token/密钥）。

## 12. 首次发布（publish）

1. 扫描本地目录：应用 `ignore`、跳过符号链接、跳过超限文件（报告而不是截断）。
2. 建 `projects/<slug>/{files,logs,conflicts,evals}` 与镜像目录树，写 `folders.json`。
3. 逐个上传：`gdrive_create_file(name, mimeType, parentId, localFilePath)`；记录 `fileId`、大小、sha256。
4. 写 `project.json` → `manifest.json`（version 1）→ `state.json`（version 1，round 0，phase `working`，无锁）→ 若已有首轮 eval 则上传 `evals/` → `logs/...-publish.json` → 更新 `projects/index.json` 的 `projects`。
5. 抽样回读校验（数量、至少一个文本文件的 sha）；不一致 → 把本次新建的文件夹移入回收站并报告，不留下半成品索引。
6. 把 slug 加进 `index.json` 的 `watch`（或用 `gdrive_collab_mark_project`）。

## 13. 增量 push（严格顺序）

1. 读 manifest、state；确认 base（`sync.json`）与 `owner`（当前应是你）。
2. 计算变更集；对每个路径做 §7 预检；失败的进入冲突流程。
3. 批量 Claim 路径锁（一次 state 写入），重读确认。
4. 逐文件：create → update → trash / rename；每次写完记录新 sha 与 fileId。
5. 校验大小（`gdrive_get_file_metadata`），文本可回读比对。
6. Claim `$manifest` → 重读 → 合并自己的条目 → `version = max+1` → 写回 → 重读确认。
7. 上传本轮 `evals/<round>-...json`（§6.2）。
8. **最后**写 `state.json`：version、round、phase、owner、next、lastEval、handoff，`updatedBy` 为自己；释放所有锁。
9. 更新 `sync.json`；追加 `push` / `eval` / `handoff` 日志。

任一步骤失败：停止后续写入，把已完成的部分照实写进 `state.json`/日志，释放锁，报告哪些文件已落地。不要把一次 push 当作原子事务。

## 14. 增量 pull

按 §7 表执行；下载用 `gdrive_download_file`（流式，无 10 MB 上限）。tombstone → 本地移入 `.collab/trash/<stamp>/`。完成后更新 `sync.json`（即使没下载任何文件也更新 `manifestVersion`）。有本地修改被远端改动挡住时写冲突副本并报告。

接手方在 pull 后应读取 `state.next` 与最近一份 eval，再开始修改。

## 15. 安全

- 拒绝发布：`.git/`、`node_modules/`、`dist/`、`dist-tests/`、`build/`、`.env*`、`credentials.json`、`token.json`、`*.pem`、`*.key`、`*.p12`、`id_rsa*`。
- 文本文件（<1 MB）扫描 `ghp_`、`github_pat_`、`AIza`、`sk-`、`xox[bp]-`、`-----BEGIN .*PRIVATE KEY-----`；命中即停止，报告路径与行号，不回显内容。
- 访问权限由用户在 Drive 网页授予具名 Google 账号（writer/reader）；本 server **不提供共享工具**，任何实现都不得把项目设为 `anyone` 公开。
- 日志/冲突/eval/handoff 中不出现凭据；需要说明时只写“已配置/未配置”。
- 删除只走回收站；本 server 没有永久删除工具。

## 16. 恢复

- **manifest 丢失/损坏**：递归 `gdrive_list_folder` 重建 `files` 树；对每个文件用 `gdrive_get_file_metadata` 取大小与 `modifiedTime`，下载计算 sha256。过程中若发现同名重复文件，保留 `modifiedTime` 最新者，其余移入 `conflicts/` 并报告。重建期间禁止推送。
- **`fileId` 失效**（文件被彻底删除）：从 manifest 移除该条，pull 时视为远端删除；在日志写入 `note` 说明。
- **`sync.json` 丢失**：强制完整 pull（本地与远端不同的文件写成冲突副本，不覆盖）。
- **`state.json` 丢失**：视为无锁、无 owner，`version` 取 manifest.version、`round` 保守取 0；继续工作前先重写一份 `phase:"working"` 的 state。
- **`evals/` 丢失**：以 `logs/` 里的 `eval` 事件和 `state.lastEval` 重建摘要；不阻塞 pull/push。
- **`projects/index.json` 丢失**：用 `gdrive_search_files` 重新解析并重建索引，不阻塞单个项目的 pull/push。

## 17. 监视与变更通知（插件侧）

`watch` 里的项目由 MCP 插件的 `CollabWatcher` **常驻定时扫描**，原则是**只做增量检测，不扫目录树**：

1. **标记**：`gdrive_collab_mark_project` 把 slug 加进 `projects/index.json` 的 `watch` 数组；没有标记的项目完全不被检查。
2. **入口缓存**：首次 tick 找根目录，读一次 `index.json`，对每个被监视项目列一次目录、记下 `state.json` 的 fileId；之后都走缓存，不再列目录。
3. **增量源**：持久化 Drive `changes.getStartPageToken` / `changes.list` 的 page token（`GDRIVE_COLLAB_CURSOR`，默认 `~/.cache/gdrive-collab/cursor.json`）。每个 tick 只调一次 `changes.list`，从返回结果里筛出属于被监视项目的 `state.json`（以及 `index.json`）的变更；不相关的变更直接丢弃。
4. **版本判定**：只有 `state.json` 真的变了才读取它，比较 `version`；`version` 增大才产生事件。协议要求**最后写 `state.json`**，所以看到新版本时对应推送已经落盘。
5. **回退**：`changes.list` 不可用时，退化为每个被监视项目一次 `files.get(fields=modifiedTime)`，仍然不扫文件树。
6. **修改方不被唤醒**：`state.json` 的 `updatedBy` 就是「上次更改者」。watcher 把以下三类视为本机写入，只推进游标、不发通知：`GDRIVE_COLLAB_SELF_AGENTS` 列出的名字；本机身份文件 `GDRIVE_COLLAB_AGENT_FILE`（默认 `~/.cache/gdrive-collab/agent.json`，`{"agent":…}` / `{"agents":[…]}`）里的名字；MCP 层在写 `state.json` 时记入 `GDRIVE_COLLAB_SELF_WRITES`（默认 `~/.cache/gdrive-collab/self-writes.json`，15 分钟窗口，跨进程共享，所以定时 `collab-check` 的新进程也认得）的 `updatedBy`。因此**每次写 state 必须带真实的 `updatedBy`**，否则修改方可能被自己的推送唤醒；`cursor.json` 的 `updatedBy` 映射记录每个项目最后看到的名字，便于排查。
7. **节流**：同一项目在 `GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC`（默认 30s）内只通知一次，事件本身仍全部保留。
8. **通知**：MCP 层发 logging notification（`logger:"collab"`, `data.type:"collab-changes"`）并触发 `gdrive://collab/events` 资源更新；agent 也可以调 `gdrive_collab_pending_changes`（`sinceSeq` 游标，`waitSec` 最长 60s 长轮询）主动取事件。通知能否真正唤醒模型取决于客户端对 MCP 通知的支持。
9. **运行方式**：随 MCP server 启动（`GDRIVE_COLLAB_AUTOSTART`），每 `GDRIVE_COLLAB_INTERVAL_SEC`（默认 120s）扫描一次，不因空闲挂起；`gdrive_collab_watch_stop` 可显式停止。

事件只说明“哪个项目、版本、谁写的、阶段/轮次与 eval 摘要”；具体改了哪些文件由接到通知的 agent 做一次 pull 得出，避免插件为了列出文件而读取 manifest。

## 18. 兼容与演进

- `protocol` 字段标识协议版本；不认识的版本应拒绝写入并提示升级。v2 在 v1 之上增加了 `round`、`phase`、`lastEval`、`next`、`handoff`、`evals/` 与递归优化规则；只读旧 v1 项目不会产生通知字段，但文件格式兼容。
- 若要引入分支、批量提交、自动 pull，必须提升协议版本并保证旧 agent 只读兼容。
