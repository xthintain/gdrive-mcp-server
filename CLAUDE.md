# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

A local MCP (Model Context Protocol) server exposing Google Drive read/write operations to AI agents over stdio. Written in TypeScript (ESM), built on `@modelcontextprotocol/sdk` and `googleapis`, authenticated via an OAuth 2.0 desktop flow. Requires Node.js >= 18.17.

## Commands

```bash
npm install                # install deps (registry pinned to npmmirror in .npmrc)
npm run build              # tsc → dist/ (required before npm start/auth/relay, which run dist/)
npm run typecheck          # tsc --noEmit
npm test                   # compile with tsconfig.test.json → dist-tests/, run node --test
npm start                  # run the MCP server on stdio
npm run auth               # interactive OAuth 2.0 browser authorization (writes token.json)
npm run auth:status        # print credentials/token status as JSON
npm run relay              # one patch-relay automation cycle, print summary JSON
npm run relay:watch        # keep checking Drive every interval (Ctrl-C stops)
npm run relay:status       # print relay config, loop state and submissions as JSON
node dist/index.js --help  # usage + env overview (printed to stderr)
```

`relay.config.json` is gitignored; `relay.config.example.json` is the template to copy.

Run a single test (test build is separate from `dist/`):

```bash
npx tsc -p tsconfig.test.json && node --test --test-name-pattern "permanently delete" dist-tests/tests/*.test.js
```

## Architecture

The server is layered so that Drive logic is independent of MCP wiring, and MCP wiring is testable against a mock:

```
src/index.ts          CLI dispatch: `auth` | `auth-status` | `relay` | default stdio server
src/config.ts         Env/.env loading + path resolution
src/auth/oauth.ts     OAuth 2.0 desktop flow, token persistence, authorized client
src/drive/service.ts  GoogleDriveService — Drive API v3 wrapper (DriveServiceInterface)
src/relay/            patch-relay automation (engine, poll loop, git, GitHub, Drive store)
src/mcp/server.ts     createDriveMcpServer(driveService, relayService?) — 20 tools + 1 resource
src/mcp/wake.ts       attachRelayWake(transport, relay) — plugin activity wakes an on-demand watch
relay-kit/sender/     sender-side skill + protocol (SKILL.md, _protocol.md, pack/seed/status scripts)
```

- **`src/index.ts`**: Thin entry point. Loads config, dispatches subcommands, otherwise builds `GoogleDriveService` from an authorized client, connects `createDriveMcpServer` to `StdioServerTransport`, and handles SIGINT/SIGTERM shutdown (plus stdin EOF in MCP mode: `StdioServerTransport` never fires `onclose` on EOF, and a ref'd continuous watch left by `gdrive_relay_watch_start` would otherwise keep the orphaned process alive). Transports are injectable at the server level (tests connect an `InMemoryTransport` to the server returned by `createDriveMcpServer`).

- **`src/config.ts`**: `loadConfig()` reads `process.env` (which always wins), then a `.env` in CWD (zero-dependency parser), resolving `GDRIVE_CREDENTIALS_PATH` / `GDRIVE_TOKEN_PATH` / `GDRIVE_OAUTH_PORT` / `GDRIVE_MAX_READ_BYTES`. Default file resolution prefers `./credentials.json` and `./token.json` in CWD, falling back to `~/.config/gdrive-mcp/`. `~` is expanded manually.

- **`src/auth/oauth.ts`**: Two entry points — `runInteractiveAuth()` starts a one-shot `http.Server` on `127.0.0.1:<port>/oauth2callback`, validates a random `state` (CSRF), exchanges the code, and writes the token; `loadAuthorizedClient()` reads the persisted token and registers an `oauth2Client.on("tokens", ...)` listener that re-persists refreshed access tokens. `persistToken()` merges with the existing file so a `refresh_token` omitted on refresh is preserved; files are written mode `0600` into a `0700` directory. The scope is `https://www.googleapis.com/auth/drive` (`DRIVE_SCOPES`).

  Because Google issues 7-day refresh tokens for External + Testing apps and never reports that deadline, `persistToken()` also stores a non-Google field `gdrive_refresh_issued_at` in `token.json`. `checkAuthStatus()` derives `refreshTokenExpiresAt` / `refreshTokenDaysLeft` / `needsReauth` from it. Tokens without the field report `refreshTokenExpiryKnown: false` and are never dated from file mtime — every token refresh rewrites the file, so mtime is not the issue time and would push the estimate into the future. Startup and `auth-status` prompt for one re-auth to start tracking. `refreshTokenTtlDays = 0` disables the estimate.

- **`src/drive/service.ts`**: All Drive API calls. `DriveServiceInterface` is the contract the MCP layer depends on — tests implement it directly, so any new Drive capability means updating the interface, `GoogleDriveService`, **and** `MockDriveService` in the test file. Key behaviors:
  - `searchFiles()` composes Drive v3 `q` clauses from `query` / `rawQuery` / `mimeType` / `folderId` / `includeTrashed`; all user values pass through `escapeQueryValue()`. `listFolder()` is a thin wrapper ordering by `folder, name`.
  - `readFileContent()` distinguishes Google Workspace files (export via `DEFAULT_EXPORT_MIME_TYPES`: Docs→Markdown with plain-text fallback, Sheets→CSV, Slides→text, Drawings→SVG) from binary files (media download). Text MIME detection uses `isTextMimeType()`; everything else is base64. Both paths enforce `maxReadBytes` and point the agent at `gdrive_download_file` instead.
  - `downloadToLocal()` streams to disk (creating parent dirs) rather than buffering.
  - `updateFileMetadata()` resolves `moveToFolderId` into `addParents`/`removeParents` by first fetching current parents.
  - All calls set `supportsAllDrives: true` and (for lists) `includeItemsFromAllDrives: true` to cover shared drives.

- **`src/mcp/server.ts`**: `createDriveMcpServer(driveService: DriveServiceInterface, relayService?: RelayServiceInterface)` is a pure factory — no auth or config knowledge. Registers the `gdrive://files/{fileId}` ResourceTemplate and 20 tools with Zod `inputSchema` + MCP `annotations` (readOnly/destructive/idempotent hints). Tool handlers catch errors and return `{ isError: true, content: [...] }` rather than throwing. `gdrive_read_file` returns a native MCP `image` block for png/jpeg/webp/gif; `gdrive_delete_file` refuses unless `confirm: true`; `gdrive_manage_sharing` validates `type`/`role` (grant) or `permissionId` (revoke) before calling the service. The six `gdrive_relay_*` tools are always registered; without a `relayService` they return an explanatory error, so the tool list never varies.

- **`src/relay/`**: the patch-relay automation, layered like the Drive code so it is testable without network:
  - `types.ts` — protocol states (`packaged/uploaded/acknowledged/resend_requested`, `received/verified/tested/repo_created/pushed/applied/rejected/needs_human`), `TERMINAL_AUTOMATION_STATES` (`applied`, `rejected`, `needs_human`), manifest/status shapes.
  - `config.ts` — `loadRelayConfig()` (env wins over `relay.config.json`); git token from `GDRIVE_RELAY_GIT_TOKEN || GITHUB_TOKEN || GH_TOKEN`, **never persisted**; `describeRelayConfig()` is the redacted view used by tools.
  - `store.ts` — `RelayStore` interface (`ensureFolder/list/find/download/readText/putText/putFile/move`) + `DriveRelayStore`; the same contract is faked in tests.
  - `command.ts` — `CommandRunner` (`spawn` with timeout → SIGKILL, capped stdout/stderr); `git.ts` wraps `git` and injects the token through `GIT_CONFIG_COUNT` + `http.https://github.com/.extraheader` so it never reaches argv or the remote URL.
  - `github.ts` — REST client used only for seed mode (`getRepo`, `createRepo`, `whoAmI`).
  - `redact.ts` — `redactSecrets()` (token patterns) + `capText()`; **every** log/feedback written to Drive passes through both.
  - `engine.ts` — `RelayEngine.runOnce()` scans `<root>/<repo>/inbox` and takes the oldest submissions up to `maxSubmissionsPerRun` whose status is `uploaded` (or a receiver state); missing/`packaged` means the sender is still uploading and is skipped. Per submission: name/path safety (`safeSegment`, manifest names, `assertInside`) → manifest/sha256 (streamed) → base equality (`origin/<branch>` equals manifest `baseCommit` **or** its tree equals `baseTree` — the receiver's `git am` rewrites commit ids, so a sender without GitHub access stops matching by commit id after the first batch; `base_moved` rejects, never auto-rebases; skipped for bundle mode, whose result.json then carries no base fields) → `git am --3way` (bundle: `git bundle verify` in the repo + `git fetch <bundle> +HEAD:refs/relay-import/head`, because a range bundle records only `HEAD`) → `HEAD^{tree}` equality → test command run in a **throwaway local clone** (`git clone --local`, own config/hooks) with the git token and `GIT_CONFIG_*` stripped from its env → push `refs/heads/relay/<stamp>-auto` (never a protected branch, never force; an identical branch already on the remote counts as success) or seed repo creation. `status.json` is re-read before every write and events merged (sender `events` may be missing), never overwritten. Ownership is a lease plus a heartbeat-renewed per-submission lock file (`<workdir>/locks`, token-checked on release): another receiver's `received/verified/tested/repo_created/pushed` younger than `GDRIVE_RELAY_CLAIM_LEASE_SEC` is left alone, and the `received` claim is re-read to confirm `updatedBy`/`updatedAt` are ours (Drive has no compare-and-set, so the loser of a near-simultaneous claim backs off). A `pushed` status is resumed by confirming the remote branch only (no re-apply, no re-test; an ls-remote failure is `remote_unreachable`, not `push_missing`); seed never writes `pushed` because it is not resumable that way and re-running it is idempotent. Before and after the test command the shared clone's remote URL plus the local and global redirecting config keys are snapshotted and compared (`git_config_poisoned` on any new key), and pushes/fetches use the captured URL with `core.hooksPath` pointed at an empty directory, so repository code cannot exfiltrate the token (a deliberate rewrite between the check and the push remains a theoretical TOCTOU). Seed verifies the bundle inside a throwaway repo (git requires a repository even for a complete bundle). Writes `status.json`, `feedback.md`, `result.json`/`reject.json`/`needs-human.json`, `automation.log` (all redacted), then moves the folder to `applied/`/`rejected/` (quick submissions: patch + sidecars moved individually; a failed move is retried on later passes) — `needs_human` stays in `inbox/` and is terminal so it is never retried.
  - `service.ts` — `RelayService` owns the timer (`intervalSec`, default 60) and the `checkNow`/`listSubmissions`/`readFeedback`/`startWatch`/`stopWatch`/`status`/`wake` facade used by both the CLI and the MCP tools. `startWatch({ onDemand: true })` (used by the MCP server) arms without polling: `wake()` — called by `src/mcp/wake.ts` for every `tools/call`/`resources/read`/`prompts/get` the transport receives — resumes it and checks immediately, and the loop suspends itself (timers cleared, no Drive traffic) after `idleSuspendSec` (default 300, 0 = never) without activity. Handshake/`tools/list` traffic does not wake it. The `relay --watch` CLI keeps a free-running timer and ignores `wake()`. Only an on-demand timer is `unref`'d (the stdio transport keeps the process alive); the free-running timer must stay referenced or `relay --watch` exits before its first poll — `tests/service.test.ts` checks that in a child process, where an in-process test cannot see it.

- **`relay-kit/sender/`**: the half of patch-relay that runs on a machine with Drive access but no GitHub access. `SKILL.md` tells the sending agent how to pack commits (quick / series / seed), upload to `inbox/` and report status; `_protocol.md` is the authoritative protocol (folder layout, naming, manifest, status lifecycle) that both the sender and `engine.ts` implement — any change to that contract must update both. `scripts/` holds the pack/seed/status helpers, not part of the TS build.

## Critical conventions

- **Never write to stdout.** Stdout is the JSON-RPC channel; every log/diagnostic in this codebase goes to `console.error` (stderr). Breaking this corrupts the MCP session.
- **ESM + NodeNext**: `package.json` has `"type": "module"` and relative imports must carry `.js` extensions (e.g. `./auth/oauth.js`) even from `.ts` files.
- **Tool contract is asserted by tests**: `tests/server.test.ts` compares the exact sorted list of 20 tool names and exercises the resource template. Adding/renaming/removing a tool requires updating that assertion. New Drive tools need a matching method on `DriveServiceInterface` and `MockDriveService`; relay tools go through `RelayServiceInterface` and `MockRelayService`.
- **Relay tests use fakes, not the network**: `tests/relay.test.ts` drives `RelayEngine` with `FakeStore` (in-memory Drive) and a `FakeRunner` that emulates `git` output, so quick/series/seed flows, `base_moved`, sha256 mismatch, terminal skipping, `needs_human` and token redaction are covered without cloning anything. `tests/service.test.ts` covers the wake/suspend lifecycle with a counting engine (short `idleSuspendSec` values instead of fake timers) and `tests/wake.test.ts` covers the transport hook against a plain `{ onmessage }` object. `tests/authStatus.test.ts` covers the refresh-token expiry estimate against temp credential/token files, including the no-timestamp (`refreshTokenExpiryKnown: false`) case.
- **Two build outputs**: `dist/` (production, `tsconfig.json`) and `dist-tests/` (includes tests, `tsconfig.test.json`). `npm test` recompiles; don't run `node --test` against stale JS.
- **Secrets**: `credentials.json`, `token.json`, and `.env` are gitignored. OAuth client must be a **Desktop app** type; credentials JSON may use either the `installed` or `web` key.

## Configuration (env / .env)

| Variable | Default | Purpose |
| --- | --- | --- |
| `GDRIVE_CREDENTIALS_PATH` | `./credentials.json` else `~/.config/gdrive-mcp/credentials.json` | OAuth client JSON |
| `GDRIVE_TOKEN_PATH` | `./token.json` else `~/.config/gdrive-mcp/token.json` | Persisted token |
| `GDRIVE_OAUTH_PORT` | `3456` | Loopback callback port for `auth` |
| `GDRIVE_MAX_READ_BYTES` | `10485760` (10 MB) | Inline read/export size cap |
| `GDRIVE_REFRESH_TOKEN_TTL_DAYS` | `7` | Refresh-token lifetime estimate; `0` disables |
| `GDRIVE_REFRESH_WARNING_DAYS` | `2` | Warn when fewer days than this remain |
| `GDRIVE_RELAY_CONFIG` | `./relay.config.json`, else the package root (next to `dist/`), else `~/.config/gdrive-mcp/relay.config.json` | Relay repos/policy. The package-root fallback exists because an MCP client may launch the server with any cwd |
| `GDRIVE_RELAY_ENABLED` / `GDRIVE_RELAY_AUTOSTART` | `1` / `1` | Master switch / start the watcher with the MCP server (autostart also needs a config file and ≥1 repo) |
| `GDRIVE_RELAY_ROOT` | `patch-relay` | Drive folder name that holds `<repo>/inbox|applied|rejected` |
| `GDRIVE_RELAY_INTERVAL_SEC` | `60` | Poll interval |
| `GDRIVE_RELAY_WORKDIR` | `%LOCALAPPDATA%\gdrive-relay` (win) / `~/.cache/gdrive-relay` | Clones, downloaded patches, logs |
| `GDRIVE_RELAY_PUSH` | `relay-branch` | `never` = apply+test only, then `needs_human` |
| `GDRIVE_RELAY_ALLOW_REPO_CREATE` | `0` | Seed mode may create GitHub repos |
| `GDRIVE_RELAY_GIT_TOKEN` | unset | GitHub token (also `GITHUB_TOKEN`/`GH_TOKEN`); env only, redacted from all Drive output |
| `GDRIVE_RELAY_TEST_TIMEOUT_SEC` / `GDRIVE_RELAY_MAX_LOG_BYTES` | `900` / `1048576` | Per-repo default overridable in `relay.config.json` |
| `GDRIVE_RELAY_MAX_PER_RUN` | `3` | Submissions processed per repo per cycle (`maxSubmissionsPerRun` in the JSON) |
| `GDRIVE_RELAY_GIT_NAME` / `GDRIVE_RELAY_GIT_EMAIL` | `gdrive-relay` / `gdrive-relay@localhost` | Commit identity for relay-applied commits |
| `GDRIVE_RELAY_MAX_FILE_BYTES` | `2147483648` (2 GB) | Per-file download cap; larger submissions are rejected (`file_too_large`) before download |
| `GDRIVE_RELAY_CLAIM_LEASE_SEC` | `900` | How long one receiver owns a submission; another receiver takes over only after the lease expires (plus a per-submission local lock file) |
| `GDRIVE_RELAY_IDLE_SUSPEND_SEC` | `300` | Plugin wake-up mode: suspend the in-process poller after this long without an MCP request; `0` keeps it polling. Does not affect `relay --watch` |
