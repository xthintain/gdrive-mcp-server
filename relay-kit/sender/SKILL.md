---
name: patch-relay
description: Sender-only edition. Package local git commits as patches or a bundle and upload them to the private Google Drive folder `patch-relay` when this machine cannot reach GitHub, so another machine can verify, apply, test and push them. For a brand-new project with no GitHub repository yet, use seed mode: bundle the whole repository (history, branches, tags) so the receiver can create the repo and push it. Also writes the submission's status.json, and reads the receiver's status.json / feedback.md to tell the user whether the submission landed and, if not, the exact error. Use when the user says this machine cannot push to GitHub, wants to send/submit commits through Google Drive, wants to create/upload a new repository, asks whether a submission succeeded or why it failed, mentions 中转提交 / 无法推送 / 传补丁 / 新项目建仓 / quick commit, or asks what to upload for the receiver.
---

# Patch Relay — 发送端（协议 v2）

这台机器能访问 Google Drive，**不能访问 GitHub**。你的职责是：把本地提交打包成可验证的补丁，上传到 Drive 的 `patch-relay/<repo-slug>/inbox/`，**持续更新状态**，并在用户问起时**读取接收端的反馈**如实回报。

你不推送、不合并、不声称"已提交到 GitHub"。

Drive 根目录里有一份 `_protocol.md`，与本文件同源；两者冲突时以 `_protocol.md` 为准（它是接收端也在读的版本）。

## 目录与命名

```
patch-relay/
  <repo-slug>/                父文件夹名：owner-name（小写）；必须与接收端 relay.config.json 的 repos key 完全一致（大小写敏感）
    inbox/                    ← 只往这里写
      quick_<stamp>_<base7>_<tree12>_<slug>.patch
      quick_<stamp>_<base7>_<tree12>_<slug>.status.json   # quick 的状态/反馈 sidecar
      quick_<stamp>_<base7>_<tree12>_<slug>.feedback.md
      series_<stamp>_<base7>_<slug>/{manifest.json,status.json,feedback.md,0001-*.patch,...}
        # 接收端还会写 result.json / reject.json / needs-human.json / automation.log
      bundle_<stamp>_<base7>_<slug>/{manifest.json,status.json,feedback.md,relay.bundle}
      seed_<stamp>_<repo-name>/{manifest.json,status.json,feedback.md,repo.bundle}   # 新项目建仓
    applied/                  ← 接收端归档，不要写
    rejected/                 ← 接收端归档，不要写（要重发就新建 stamp）
```

- `stamp`：UTC `YYYYMMDDTHHMMSSZ`
- `base7`：补丁所基于提交的短 SHA 前 7 位
- `tree12`：本地 `HEAD^{tree}` 前 12 位
- `slug`：分支名 kebab-case，`[a-z0-9-]`，≤ 40 字符

## 状态与反馈（v2）

每个提交带一份 `status.json`，发送端和接收端都往 `events` 里追加，**只追加、不改历史**，`state` 等于最后一条事件。

| 状态 | 谁写 | 含义 |
| --- | --- | --- |
| `packaged` | 你 | 已打包，尚未上传 |
| `uploaded` | 你 | 全部文件传完并核对过大小 |
| `received` | 接收端 | 已被某台接收端认领 |
| `verified` | 接收端 | sha256 / 基线 / 树哈希通过 |
| `tested` | 接收端 | 测试跑完（命令、通过数、失败数） |
| `repo_created` | 接收端 | seed 模式：GitHub 仓库已创建（空） |
| `pushed` | 接收端 | 已推送，带 commit 和 ref |
| `applied` | 接收端 | **终态**：已推送并归档 |
| `rejected` | 接收端 | **终态**：未推送，原因见 feedback |
| `needs_human` | 接收端 | **终态**：自动化停在这里，原因和可直接执行的命令写在 `feedback.md`；它做到哪一步只看 `status.json`（早期失败可能什么都没做） |
| `acknowledged` | 你 | 已把结果告诉用户 |
| `resend_requested` | 你 | 用户决定重发（新 stamp） |

- 你**只能写** `packaged` / `uploaded` / `acknowledged` / `resend_requested`。
- 接收端可能是**自动微服务**（随 MCP 插件请求唤醒，使用中每 60 秒检查一次），也可能由 Claude 手工处理；对你来说流程不变。看到 `needs_human` 时：读 `feedback.md` / `needs-human.json`（`automation.log` 只有在接收端实际跑过命令时才存在），把人工步骤转告用户。`needs_human` 是终态：补接收端配置**不会**让它自己重跑——要么按 feedback 人工完成，要么用**新 stamp** 重发；**不要删掉重传**。
- 写状态用随包脚本：

```bash
node scripts/relay-status.mjs <submission 目录或 .status.json> <sender|receiver> <state> "说明"
node scripts/relay-status.mjs <submission 目录或 .status.json> show
```

- 每次更新后把 `status.json` 覆盖上传回 submission 目录（已存在用 `gdrive_update_file_content`，不存在才 `gdrive_create_file`）。
- 接收端进入终态时会写 `feedback.md`：成功写推送 commit/ref、测试结果、是否需要开 PR；失败写 reason、期望 vs 实际、**下一步具体怎么做**；`needs_human` 写自动化已完成到哪一步、还差什么、可直接执行的命令。

### 用户问"提交到哪了 / 成功了吗 / 报什么错"

1. `gdrive_search_files` 按 submission 名在 `inbox/` 找；**找不到就继续在 `applied/`、`rejected/` 里找**（归档不删除）。
2. 读 `status.json`、`feedback.md`（有 `result.json` / `reject.json` 也读）。
3. 按模板原样回报，**读完再写 `acknowledged`**：

```
提交:   series_..._babf97f_main
状态:   applied | rejected | needs_human | 处理中(verified) | 已上传待接收
时间:   2026-11-27T02:24:02Z
结果:   d3d8845 → refs/heads/relay/...（需要开 PR）
错误:   base_moved：期望 babf97f，实际 2cabe39
下一步: rebase 到最新 origin/main，用新 stamp 重发
```

- 没有 `applied` 就**不要说"已提交"**；只能说"已上传，等待接收端处理（当前状态 X）"。
- 用户决定重发时，先写 `resend_requested`，再以**新的 stamp** 重新走完整流程；旧提交留在 `rejected/`。

## 模式判定（quick / series / bundle / seed）

| 条件 | quick | series | bundle | seed |
| --- | --- | --- | --- | --- |
| 适用 | 已有仓库，1 个提交 | 已有仓库，≥ 2 个提交 | 已有仓库，含合并/二进制 | **还没有 GitHub 仓库** |
| 提交数 | 恰好 1 | ≥ 2 | 任意 | 任意 |
| 二进制 | 无 | 无或很小 | 有 | 任意（记入 bundle） |
| 体积 | < 256 KB | < 10 MB | 任意 | < 2 GB（Drive 单文件上限远大于此） |
| 区间含合并提交 | 否 | 否 | 是 | 是（bundle 保留合并） |

拿不准选 **series**。区间里 `git rev-list --merges <base>..HEAD` 非空 → **必须 bundle**（`format-patch` 会丢合并语义）。

### seed 模式：给还没有 GitHub 仓库的新项目

**补丁无法从零建仓**：没有可用的 base，而"初始提交"会变成包含整个项目的一个巨大 patch。新项目走 **seed**——把完整历史打成 git bundle，接收端校验、clone、跑测试、在 GitHub 建仓库并推送。

**上传前先确认接收端配好了**（发送端改不了接收端的配置，这步找用户或接收端操作）：

1. 父文件夹名（`<repo-slug>`）= `<owner>-<repoName>`，全小写，且必须与接收端 `relay.config.json` 的 `repos` key **完全一致**（大小写敏感）；
2. 该条目要带 `"owner": "<GitHub 账号>"`——manifest 里没有 owner，接收端推断不出来；
3. 接收端开启建仓：`allowRepoCreate: true` 或 `GDRIVE_RELAY_ALLOW_REPO_CREATE=1`；
4. 接收端有 git token：`GDRIVE_RELAY_GIT_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`。

缺任何一项，自动接收端会停在 `needs_human`（`repo_not_configured` / `repo_creation_disabled` / `git_token_missing`），而 `needs_human` 是终态：补配置**不会**让这一单自己重跑，只能人工推送或用新 stamp 重发。

```bash
bash scripts/relay-seed.sh ./relay-out <repo-name> private <owner-repo-slug>
# → seed_<stamp>_<repo-name>/{repo.bundle, manifest.json, status.json}
```

- 第 4 个参数就是父文件夹名；省略时脚本会从 `origin` 推出 `<owner>-<repoName>`，没有 `origin` 就报错要求显式传入。
- bundle 带的是**真实历史**（作者、提交时间、标签、所有本地分支），不是快照；接收端 clone 出来树哈希与本地一致。
- 有 git-lfs（bundle 只带指针）、单文件 > 2 GB、或历史里塞了大文件 → 脚本拒绝，改走快照 fallback。
- 仓库名、owner 和可见性（private/public）上传前跟用户确认一次。人工/Claude 接收端建仓前会再确认一次；**自动微服务不会**——它按 manifest 的 `repoName` / `visibility` 和配置里的 `owner` 直接执行。
- 上传三个文件（`repo.bundle`、`manifest.json`、`status.json`），然后写 `uploaded`。

**快照 fallback**（历史过大或含 LFS 时）：

```bash
git archive --format=tar.gz -o project.tar.gz HEAD
```

接收端解压后 `git init` + 一次 initial commit 再推送。**会丢失全部历史**，只在 bundle 不可行时使用，并要在汇报里明确说明。

判断顺序：GitHub 上**没有**该仓库 → seed；有仓库但空（无提交）→ 也走 seed；有仓库且有提交 → quick/series/bundle。**seed 成功（`applied`）之后，后续更新一律走补丁**（见 0b），只传新增提交。

## 流程

### 0. 先判断：补丁还是 seed

- GitHub 上还没有这个仓库，或仓库是空的（没有任何提交）→ 走 **seed**（见上一节），打包、上传、写 `uploaded` 后按普通的回报模板汇报。
- 已有仓库且有提交 → 继续往下，先确定 base。

### 0b. 补丁模式：先搞清楚 base

`<base>` 是接收端**上一次成功应用的那个提交的内容**。分两种情况：

- **本机能访问 GitHub**：`git fetch` 后 `git rev-parse origin/<branch>`，确认它确实是远端 tip。
- **本机不能访问 GitHub**（本 skill 的常态）：用**上一次提交的 head**——上次打包汇总打印的 `head:`，或上次 manifest 的 `headCommit`。它在本地一定存在。

为什么这样也行：接收端用 `git am` 应用补丁时会**重写提交 ID**（内容不变；seed 的 bundle 会原样推送，提交 ID 保留，快照 fallback 则是新的初始提交），所以从第二批起远端主线的 SHA 和你的本地 SHA 不再相等；`relay-pack.sh` 因此在 manifest 里同时写 `baseCommit` 和 `baseTree`（base 提交的树）。接收端只要 **commit 或 tree** 有一项与 `origin/<branch>` 一致就接受，再用 `headTree` 校验最终内容。

规则：

- **seed 一旦 `applied`，以后一律发补丁（series），不要再发 seed**——否则整个仓库又传一遍，而且会因仓库已存在被拒。
- 只传**新增的提交**（`<base>..HEAD`），通常几 KB 到几百 KB，不是整仓。
- 接收端推的是 `relay/<stamp>-auto`。**先把它合进主线再发下一批**；主线没前进时它的树还停在上一批，下一批会被 `base_moved` 拒绝。
- **quick 记录不了 baseTree**，只适用于"base 就是远端 tip（且是远端默认分支）"的机器；看不到 GitHub 时脚本会自动改用 series（显式传 `quick` 会报错）。
- **bundle 的 base 提交必须已存在于接收端仓库**；只在 seed 刚成功时成立，收到过 `git am` 批次之后 bundle 一定验不过。含合并提交时先和用户/接收端约定：要么压平历史（rebase）改发 series，要么让接收端人工处理。
- **没有 `origin` 的仓库**（seed 出来的新项目常见）：发补丁前设 `RELAY_REPO_SLUG=<owner>-<repo>`，脚本不再用目录名猜 Drive 文件夹，猜错会传到接收端没配置的文件夹。
- 不要用"本地 HEAD 的分叉点"或 `HEAD^` 猜 base：脚本会拒绝不存在的提交，但范围选错会把不该发的提交也发出去。

### 1. 预检（不要跳过）

```bash
git status --porcelain          # 必须为空
git rev-list --count <base>..HEAD
git rev-list --merges --count <base>..HEAD
git diff --stat <base>..HEAD
git diff <base>..HEAD | grep -nEi '(api[_-]?key|secret|password|passwd|token|BEGIN [A-Z ]*PRIVATE KEY)' || true
```

工作区不干净就停下（未提交改动不会被 `format-patch` 带上，会静默丢失）。命中疑似密钥也停下交给用户。

### 2. 打包（脚本会自动写入 `packaged` 状态）

```bash
bash scripts/relay-pack.sh <base>
# → ./relay-out/quick_...patch + .status.json
#   或 series_.../ 或 bundle_.../（内含 status.json）
```

手工等价：

```bash
git format-patch --binary --no-signature <base>..HEAD -o relay-out/series_.../
node scripts/relay-status.mjs relay-out/series_... sender packaged "series, N commits, base <base7>, tree <tree12>"
```

必须带 `--binary`。bundle：`git bundle create .../relay.bundle <base>..HEAD`。

### 3. 上传

按顺序确保目录存在（`gdrive_search_files` 按名称 + 父目录 ID 查；没有就 `gdrive_create_folder`）：

```
patch-relay  →  <repo-slug>  →  inbox
```

然后上传，**一律用 `localFilePath`**：

- quick：`.patch` + `.status.json` 两个文件
- series/bundle：`manifest.json`、`status.json`、每个补丁/bundle

上传后核对返回 `size` 与本地字节数一致；不一致就重传。

### 4. 写 `uploaded` 并同步

```bash
node scripts/relay-status.mjs <submission> sender uploaded "4 files, 127KB, sha256 self-checked"
```

把更新后的 `status.json` 覆盖上传回同一目录。

### 5. 回报

```
模式:      quick | series | bundle
提交数:    N（<base7>..<head7>）
Drive:     patch-relay/<repo-slug>/inbox/<name>
状态:      uploaded（等待接收端处理）
base:      <base 完整 SHA>
baseTree:  <完整 SHA>（接收端在 SHA 不同时按树匹配）
headTree:  <完整 SHA>
体积:      <bytes>
下一步:    接收端下载 → 校验 → git am → 测试 → push；结果写在 status.json / feedback.md
```

明确说一句：**这一步只到了 Google Drive，还没有进 GitHub。** 用户以后问结果，按上面的"读反馈"流程处理。

## 接收端会怎么校验（决定你打包时要守什么）

1. series/bundle 的每个文件 sha256 必须与 manifest 一致
2. `origin/<branch>` 必须与 manifest 的 `baseCommit` **或** `baseTree` 一致，否则拒收 `base_moved`（仅 series；bundle 由 `git bundle verify` 保证 base 提交存在。`baseTree` 就是为此存在：接收端的 `git am` 会改提交 ID，内容不变）
3. `git am --3way` 后 `HEAD^{tree}` 必须等于 manifest 的 `headTree`（quick 比对文件名里的 `tree12`）
4. 接收端会重跑测试

seed 模式额外检查：

5. `git bundle verify repo.bundle` 必须通过，sha256 与 manifest 一致
6. clone 出来的 `HEAD^{tree}` 必须等于 manifest 的 `headTree`
7. 目标仓库名不能已经是一个**非空**仓库（拒收 `repo_exists`）；空仓库可以

因此：base 不能凑、二进制必须带 `--binary`、含合并就走 bundle、manifest 里的树哈希不能手改。

## 失败处理

| 症状 | 处理 |
| --- | --- |
| MCP 报 `invalid_grant` | token 过期（External+Testing 约 7 天）：在有浏览器的机器跑 `npm run auth`，把新 `token.json` 同步过来后重试 |
| `gdrive_create_file` 失败/体积不符 | 重传同一份文件；连续两次失败改用 bundle 重新打包 |
| 不知道 base 该取哪个 | 停下问用户，不要用 `HEAD^` 猜 |
| 接收端回了 `base_moved` | 反馈里给了期望的 commit/tree 和实际值：先把上一批 `relay/<stamp>-auto` 合进主线（还没合的话），再用**上次发送的 head** 作 base、以**新的 stamp** 重发（quick 改成 series）；旧单留在 `rejected/` |
| 接收端回了 `repo_exists` | 目标仓库名已被占用且非空：换名字，或改为对该仓库发 patch（先确认它已有 base 提交） |
| 接收端回了 `bundle_invalid` | bundle 传输损坏或非自包含：重新打包并重传；连续两次失败检查是否触发了 LFS |
| seed 时脚本报 LFS | bundle 只带 LFS 指针：改用 `git archive` 快照，并告知用户历史会丢失 |
| 接收端回 `repo_not_configured` | `needs_human`：接收端 `relay.config.json` 没有该仓库条目 | 让接收端加 key = **父文件夹名**（大小写一致）的条目；seed 还要 `owner`、开建仓、配 token。改完**用新 stamp 重发**（终态不会自动重跑），或人工建仓推送 |
| 接收端回 `repo_creation_disabled`（seed） | `needs_human`：接收端没开建仓 | 接收端设 `allowRepoCreate: true` / `GDRIVE_RELAY_ALLOW_REPO_CREATE=1` 后新 stamp 重发，或人工建仓推送 |
| 接收端回 `git_token_missing` | `needs_human`：接收端没有推送凭据 | 接收端配置 `GDRIVE_RELAY_GIT_TOKEN`（或 `GITHUB_TOKEN`/`GH_TOKEN`）后新 stamp 重发 |
| 接收端回 `push_disabled` / `push_failed` / `remote_unreachable` | `needs_human` | 按 `feedback.md` 里的命令人工完成；不用重发 |
| 用户只想看进度 | 读 `status.json` 汇报，不要催、不要重发 |

## 禁止

- 不向 `applied/`、`rejected/` 写入或移动任何东西（那是接收端的位置）
- 不删除 Drive 里的任何文件
- 不复用旧 `stamp`，不改已上传的 manifest，不改 `status.json` 的历史事件
- 不替接收端写 `received` / `verified` / `tested` / `pushed` / `applied` / `rejected` / `needs_human`
- 不声称推送成功
