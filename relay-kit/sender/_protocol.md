# Patch Relay Protocol v2

Git patches travel through this Drive folder when the sending machine cannot reach GitHub.

Roles: **sender** (Drive yes, GitHub no) and **receiver** (GitHub yes). One submission is handled by exactly one receiver, oldest `stamp` first.

v2 adds a shared, append-only `status.json` per submission (both sides update it) and a `feedback.md` the receiver writes on the final outcome, so the sender can always answer "did it land, and if not, what failed".

A brand-new project does not travel as patches — there is no base to apply onto, and the initial commit would be one enormous patch. It travels as a **seed**: a full-history git bundle the receiver clones, tests, and pushes into a newly created GitHub repository.

## Layout

```
patch-relay/
  _protocol.md
  <repo-slug>/                 owner-name, lowercase; this exact folder name is the receiver's relay.config.json key
    inbox/                     sender writes only here
      quick_<stamp>_<base7>_<tree12>_<slug>.patch
      quick_<stamp>_<base7>_<tree12>_<slug>.status.json
      quick_<stamp>_<base7>_<tree12>_<slug>.feedback.md
      series_<stamp>_<base7>_<slug>/
        manifest.json
        status.json
        feedback.md
        result.json | reject.json | needs-human.json
        automation.log             # automatic receivers only (redacted, size-capped)
        0001-<subject>.patch ...
      bundle_<stamp>_<base7>_<slug>/
        manifest.json
        status.json
        feedback.md
        relay.bundle
      seed_<stamp>_<repo-name>/        # new project: full-history bundle
        manifest.json
        status.json
        feedback.md
        repo.bundle
    applied/                   moved here after a successful push (+ result.json)
    rejected/                  moved here on failure (+ reject.json); never delete
```

A submission whose state is `needs_human` stays in `inbox/` together with its files, logs and instructions — the automatic receiver will not touch it again.

`stamp` = UTC `YYYYMMDDTHHMMSSZ`. `base7` = short SHA of the commit the patches apply onto. `tree12` = first 12 hex of the sender's `HEAD^{tree}`. `slug` = kebab-case branch/subject, `[a-z0-9-]`, <= 40 chars.

## Status and feedback (v2)

`status.json` is append-only: both sides add `events`, `state` mirrors the last one, earlier events are never edited.

| state | writer | meaning |
| --- | --- | --- |
| `packaged` | sender | files produced, not uploaded yet |
| `uploaded` | sender | all files uploaded and size-checked |
| `received` | receiver | downloaded and claimed |
| `verified` | receiver | sha256 / base / tree checks passed |
| `tested` | receiver | tests finished (report pass/fail counts) |
| `repo_created` | receiver | seed only: the empty GitHub repository now exists |
| `pushed` | receiver | pushed, commit + ref in the message |
| `applied` | receiver | terminal: pushed and archived |
| `rejected` | receiver | terminal: not pushed, reason in feedback |
| `needs_human` | receiver | terminal for automation: the remaining step needs a person (reason + exact commands in `feedback.md`, details in `needs-human.json`; `automation.log` only exists when the receiver actually ran something) |
| `acknowledged` | sender | sender read the outcome and told the user |
| `resend_requested` | sender | user decided to resend under a new stamp |

- Sender writes only `packaged`/`uploaded`/`acknowledged`/`resend_requested`; receiver writes only `received`/`verified`/`tested`/`repo_created`/`pushed`/`applied`/`rejected`/`needs_human`.
- `applied`, `rejected` and `needs_human` are terminal: automation must not process a submission whose `status.json` already ends in one of them. `needs_human` is not a failure — never delete it or silently retry it; complete the manual step, or resend with a new stamp. This matters for receiver-side reasons (`repo_not_configured`, `repo_creation_disabled`, `git_token_missing`): fixing the receiver's config does **not** resume that submission — resend under a new stamp, or create/push by hand.
- After every transition the writer uploads `status.json` back to the submission folder (`gdrive_update_file_content` if it exists, else `gdrive_create_file`).
- After a terminal state the receiver also writes `feedback.md`: for `applied` the commit/ref, test result, whether a PR is needed and any deviation; for `rejected` the reason code, expected vs actual, a short output excerpt and the concrete next step for the sender (usually: fetch, rebase, resend with a new stamp).
- The sender answers progress questions by searching the submission name in `inbox/`, then `applied/` and `rejected/`, reading `status.json` + `feedback.md`. Never call a submission "pushed" before `applied`.

```json
{
  "protocol": 2,
  "submission": "series_20261127T015933Z_babf97f_main",
  "state": "applied",
  "updatedAt": "2026-11-27T02:24:02Z",
  "updatedBy": "Nova",
  "updatedBySide": "receiver",
  "events": [
    { "at": "2026-11-27T02:00:03Z", "by": "ace", "side": "sender", "state": "uploaded", "message": "series, 3 commits, base babf97f, tree 435190b2" },
    { "at": "2026-11-27T02:03:10Z", "by": "Nova", "side": "receiver", "state": "received", "message": "4 files downloaded" },
    { "at": "2026-11-27T02:24:02Z", "by": "Nova", "side": "receiver", "state": "applied", "message": "pushed d3d8845 to relay/20261127T015933Z-main" }
  ]
}
```

Write it with `scripts/relay-status.mjs` (shipped in the sender kit and in the receiver skill):

```bash
node relay-status.mjs <dir | status.json> show
node relay-status.mjs <dir | status.json> <sender|receiver> <state> "message" [--by NAME]
```

## Modes

| condition | quick | series | bundle | seed |
| --- | --- | --- | --- | --- |
| use when | repo exists, 1 commit | repo exists, 2+ | repo exists, merges/binaries | **no GitHub repo yet** |
| commits | exactly 1 | 2+ | any | any |
| binaries | none | none/small | yes | any (inside the bundle) |
| size | < 256 KB | < 10 MB | any | < 2 GB |
| merge commits in range | no | no | yes | yes (bundle keeps them) |

If unsure, use **series**. Any merge commit or large binary requires **bundle**.

Decision order: no repository → **seed**; repository exists but has no commits → **seed**; repository has commits → quick/series/bundle.

### Incremental after a seed

A seed is sent once. Once the repository exists, every later submission is a **patch of the new commits only**. The sender cannot reach GitHub, and the receiver's `git am` rewrites commit ids while keeping the content identical, so from the second batch on the sender's base commit is no longer the remote tip. `relay-pack.sh` therefore records **`baseTree`** next to `baseCommit`, and the receiver accepts the base when **either** matches `origin/<branch>`; the applied result is still verified against `headTree`. Merge each pushed relay branch before cutting the next batch, otherwise the next base tree does not match. Quick patches carry no base tree (name only has `base7`) and only work from the remote's default branch; a bundle's base commit must already exist in the receiver's clone, which stops being true after a `git am` batch (a plain bundle seed preserves commit ids). A repository with no `origin` must pass `RELAY_REPO_SLUG`, or the patches land in a folder the receiver does not know.

### seed (new repository)

`git bundle create repo.bundle --branches --tags HEAD` carries the real history (authors, dates, branches, tags), so the receiver can create the repository and push without rewriting anything. A patch cannot do this: there is no base, and an initial commit becomes one huge patch.

A seed cannot be completed hands-off until the receiver is configured: `relay.config.json` must contain `repos["<exact parent folder name>"]` (lowercase `owner-name`, case-sensitive) with `"owner": "<GitHub account>"` — the manifest carries no owner — repository creation must be enabled (`allowRepoCreate` or `GDRIVE_RELAY_ALLOW_REPO_CREATE=1`), and a git token must be in the environment. Missing any of them ends in `needs_human`, which is terminal: fix the config, then resend under a new stamp.

Refused by the packaging script: repositories using git-lfs (a bundle stores pointers only), bundles over 2 GB, and tracked secret-shaped files. Fallback when a bundle is impossible: `git archive --format=tar.gz -o project.tar.gz HEAD` — a snapshot that **loses all history**; say so when reporting.

## Automatic receiver (optional)

The receiver may be the `gdrive-mcp-server` relay microservice (`node dist/index.js relay --watch`, the scheduled `relay` command, or — the usual setup — the MCP server itself, which wakes the relay whenever an agent sends it a request and suspends it again after `idleSuspendSec`, default 300 s, without one). It polls this folder every 60 s (configurable), processes the oldest pending submission per repository, and performs the receiver steps above automatically. Everything it cannot finish ends as `needs_human`, with:

- `feedback.md` — what was done, what is missing, and the exact commands to run;
- `needs-human.json` — machine-readable `reason` + `detail`;
- `automation.log` — full output, with tokens redacted and size capped, when the receiver actually ran something (a reason detected before any work, such as `repo_not_configured`, writes none).

Reasons that end in `needs_human` instead of `rejected`: `repo_not_configured`, `missing_manifest`, `clone_failed`, `checkout_failed`, `push_failed`, `push_missing` (status says `pushed` but the remote branch is gone), `remote_unreachable` (ls-remote failed; retry after fixing network/credentials), `test_setup_failed` (the test sandbox clone could not be created), `push_disabled` (`GDRIVE_RELAY_PUSH=never`), `repo_creation_disabled` (seed, auto-create off), `git_token_missing`, `tags_failed` (seed branch pushed, tags not), `git_config_poisoned` (the test command rewrote the clone's git config; nothing was pushed), `missing_files` (quick patch vanished), `unsafe_name` (submission/repo name is not a safe path segment), `automation_error` (unexpected internal failure). Sender-side handling splits in two: reasons completed in place (`push_disabled`, `push_failed`, `tags_failed`, `remote_unreachable`, `push_missing`) are finished by running the listed command on the receiver; receiver-config reasons (`repo_not_configured`, `repo_creation_disabled`, `git_token_missing`) are fixed in `relay.config.json` / the environment and then need a resend under a new stamp (or a hand-made push), because the stopped submission is terminal. In both cases, read the files the receiver left, do the listed step, and only resend if the user decides to.

The sender never needs to know whether the receiver is a person or the microservice: the state machine and the files are identical.

## Sender

1. Preflight: clean worktree, `git rev-parse HEAD^{tree}`, `git rev-list --merges <base>..HEAD`, scan the diff for secrets. `<base>` is the commit the receiver last applied: with GitHub access that is `origin/<branch>`; without it (the normal case here) it is your own previous submission's head, whose tree must equal the remote tree — that is what `baseTree` is for.
2. Produce: `git format-patch --binary --no-signature <base>..HEAD -o <dir>` (or `-1` for quick, or `git bundle create relay.bundle <base>..HEAD`). For seed use `scripts/relay-seed.sh <out> <repo-name> private`. Write `packaged`.
3. Upload with the google-drive MCP tools: `gdrive_search_files` / `gdrive_create_folder` to ensure `patch-relay/<repo-slug>/inbox`, then `gdrive_create_file` with `localFilePath` (never read large files inline). Include `status.json`.
4. Write `uploaded` and upload the updated `status.json`.
5. Report the Drive path, mode, `base7`, `tree12`, current state, and that nothing has reached GitHub yet.
6. When asked for the outcome: read `status.json` + `feedback.md` from inbox/applied/rejected, report verbatim, then write `acknowledged`.

## Receiver

1. List `inbox/`, pick the oldest `stamp` whose `status.json` is not terminal. Read `status.json` first if present, and only start on `uploaded` (or a receiver state such as `received`/`verified`): a missing or `packaged` status means the sender is still uploading, so leave it for the next round. A submission another receiver claimed (`received`/`verified`/`tested`/`repo_created`) is also left alone until its lease expires.
2. Download with `gdrive_download_file` into a temp dir. Write `received` and upload it before validating (claims the submission).
3. Verify: series/bundle sha256 from manifest; `git fetch origin`. For **series**, `refs/remotes/origin/<branch>` must equal `baseCommit`, **or** its tree must equal `baseTree` (same content, different commit id — normal after a seed or `git am`) — otherwise **reject `base_moved`** (ask sender to rebase and resend). Bundle mode has no such comparison: `git bundle verify` already fails when the bundle's base commit is missing, and nothing is compared with `origin/<branch>` — record no `baseMatchedBy` for it. Never rebase or 3-way onto a moved tip on your own.
4. Apply on a temp branch: `git switch -c relay/<stamp> refs/remotes/origin/<branch>`, `git am --3way *.patch` (when the base matched by tree, `<baseCommit>` is not in the clone — that is expected; the remote tip has the same content). For bundle `git fetch relay.bundle 'HEAD:refs/relay/import'` then `git switch -c relay/<stamp> refs/relay/import` (a `<base>..HEAD` bundle contains only `HEAD`, never `refs/heads/*`; `git bundle verify` must run inside the repository because the base commit is a prerequisite). Write `verified` when checks pass.
5. Verify content, not commit SHA (`git am` rewrites the committer): `git rev-parse HEAD^{tree}` must equal `headTree` (quick: prefix-compare `tree12`). Mismatch -> reject `content_mismatch`.
6. Run the repo's tests on the receiver; compare against the unpatched base so environment failures are not blamed on the patch. Write `tested` (counts), then `pushed`.
7. Push `git push origin HEAD:refs/heads/<branch>`. Never push to a protected branch and never `--force`: use `refs/heads/relay/<stamp>-<slug>` instead and say a PR is needed.
8. Write `result.json` and `feedback.md`, write `applied`, upload `status.json` / `result.json` / `feedback.md`, then move the submission to `applied/` with `gdrive_update_file_metadata` (`moveToFolderId`). On failure: `reject.json`, `feedback.md`, `rejected` state, move to `rejected/`. When the remaining step needs a person: `needs-human.json`, `feedback.md` with the exact commands, `needs_human` state, and leave the folder in `inbox/`. Never delete inbox items.

For `mode: "seed"`, steps 3-7 become: verify `sha256` and `git bundle verify`; `git clone repo.bundle <dir>` and compare `HEAD^{tree}` with `headTree`; run the tests (`tested`); **confirm repository name, owner and visibility with the user** (the microservice uses `repoName`/`visibility` from the manifest plus `repos.<slug>.owner` in its config instead); check `git ls-remote https://github.com/<owner>/<name>.git` — non-empty means reject `repo_exists`, never overwrite; create the empty repository (`gh repo create ... --source=. --remote=origin --push`, or an empty repo on the web plus `git remote add` / `git push -u origin <branch>` / `git push origin --tags`); record `repo_created`, then `pushed`. Only `<branch>` and tags are pushed; other branches in the bundle are listed in `feedback.md` for the user to decide. `result.json` additionally carries `repoUrl`, `visibility`, `pushedRefs`, `extraBranches`, `headTree` and `baseForNext` (the tree the next patch's base should carry).

## manifest.json (series / bundle)

```json
{
  "protocol": 2,
  "mode": "series",
  "repo": "owner/name",
  "remote": "git@github.com:owner/name.git",
  "branch": "feature/x",
  "baseCommit": "<40 hex>",
  "baseTree": "<40 hex>",
  "headCommit": "<40 hex>",
  "headTree": "<40 hex>",
  "commitCount": 3,
  "createdAt": "2026-11-26T08:15:00Z",
  "machine": "remote-box",
  "tests": "not run",
  "files": [{ "name": "0001-....patch", "bytes": 1234, "sha256": "<64 hex>" }],
  "apply": "git am --3way 0001-*.patch",
  "push": "git push origin HEAD:refs/heads/feature/x"
}
```

seed manifest:

```json
{
  "protocol": 2,
  "mode": "seed",
  "repoName": "new-project",
  "visibility": "private",
  "branch": "main",
  "headCommit": "<40 hex>",
  "headTree": "<40 hex>",
  "commitCount": 12,
  "createdAt": "2026-11-26T08:15:00Z",
  "machine": "remote-box",
  "files": [{ "name": "repo.bundle", "bytes": 1234567, "sha256": "<64 hex>" }],
  "apply": "git clone repo.bundle <dir>",
  "push": "git push -u origin main && git push origin --tags"
}
```

## result.json / reject.json

```json
{ "protocol": 2, "status": "applied", "mode": "series", "submission": "<name>",
  "pushedCommit": "<40 hex>", "pushedRef": "refs/heads/feature/x",
  "baseCommit": "<origin/<branch> when applied>", "baseTree": "<its tree>",
  "headTree": "<tree of the pushed commit>", "baseMatchedBy": "commit | tree",
  "baseForNext": { "tree": "<headTree; the next patch's base tree>" },
  "appliedBy": "<machine>", "appliedAt": "<ISO>", "tests": "npm test (18 passed)", "notes": "" }
```

`baseCommit` / `baseTree` / `baseMatchedBy` exist only for quick and series. Bundle mode never compares the base with `origin/<branch>` (its prerequisite commit is checked by `git bundle verify` and may come from another branch), so it omits them instead of claiming a match. A crash-resumed apply (`pushed` status, bookkeeping missing) may omit the base fields too; it keeps `headTree` / `baseForNext` when the local relay branch is still in the clone.

```json
{ "protocol": 2, "status": "rejected",
  "reason": "base_moved | sha256_mismatch | content_mismatch | apply_conflict | tests_failed | missing_files | invalid_manifest | invalid_name | unknown_branch | bundle_invalid | repo_exists",
  "detail": "expected base abc1234, origin/feature/x is def5678",
  "appliedBy": "<machine>", "appliedAt": "<ISO>" }
```

`needs-human.json` uses the same shape with `"status": "needs_human"` and one of: `repo_not_configured`, `missing_manifest`, `clone_failed`, `checkout_failed`, `push_failed`, `push_missing`, `remote_unreachable`, `test_setup_failed`, `push_disabled`, `repo_creation_disabled`, `git_token_missing`, `tags_failed`, `git_config_poisoned`, `missing_files`, `unsafe_name`, `automation_error`.

seed `result.json` adds `repoUrl`, `visibility`, `pushedRefs`, `extraBranches`.

## feedback.md (receiver -> sender)

Must be written with every terminal state.

```md
# applied — series_<stamp>_<base7>_<slug>
- pushed: <commit> -> refs/heads/relay/<stamp>-<slug>
- tests: <command> (<n> run, <m> pass, <k> pre-existing failures)
- you need to: open a PR or merge locally — **merge before the next submission**,
  otherwise origin/<branch>'s tree is still the previous one and the next
  batch's base tree will not match (base_moved)
- notes: <any deviation, e.g. base matched by tree>
```

```md
# rejected — series_<stamp>_<base7>_<slug>
- reason: base_moved
- expected: origin/main == <sha>
- actual: origin/main == <sha>
- next: fetch + rebase onto the new tip, resend with a NEW stamp; this folder stays in rejected/
- output excerpt: ...
```

```md
# needs human — quick_<stamp>_<base7>_<tree12>_<slug>.patch
- reason: push_disabled
- done: verified + tested; applied locally on branch relay/<stamp>-auto
- you need to: git -C "<workdir>/repos/<repo-slug>" push origin relay/<stamp>-auto
- this submission stays in inbox/ with state needs_human; automation will not retry it
```

## Rules

- Patches contain source code. Keep this Drive folder private; never create sharing links.
- Never rewrite `baseCommit` / `headTree` to make verification pass, and never rewrite `status.json` history.
- Never reuse a `stamp`; a resend is a new submission and the old one stays in `rejected/` (or `inbox/` when it ended `needs_human`).
- Never delete or hand-edit a `needs_human` submission to make automation pick it up again; finish the manual step, or resend under a new stamp.
- Automation must never log or upload the git token: it is read from the environment (`GDRIVE_RELAY_GIT_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`) only, injected via `http.extraheader`, and every file written to Drive is redacted.
- Access tokens for External + Testing OAuth apps expire after ~7 days; refresh by running `npm run auth` on a machine with a browser and syncing `token.json`.
