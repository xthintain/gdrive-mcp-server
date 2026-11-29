# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

A local MCP (Model Context Protocol) server exposing Google Drive read/write operations to AI agents over stdio, plus **Drive Collab**: a Drive-backed, incremental collaboration protocol that lets two agents take turns optimizing the same project. Written in TypeScript (ESM), built on `@modelcontextprotocol/sdk` and `googleapis`, authenticated via an OAuth 2.0 desktop flow. Requires Node.js >= 18.17.

## Commands

```bash
npm install                # install deps (registry pinned to npmmirror in .npmrc)
npm run build              # tsc → dist/ (required before npm start/auth, which run dist/)
npm run typecheck          # tsc --noEmit
npm test                   # compile with tsconfig.test.json → dist-tests/, run node --test
npm start                  # run the MCP server on stdio
npm run auth               # interactive OAuth 2.0 browser authorization (writes token.json)
npm run auth:status        # print credentials/token status as JSON
npm run collab:status      # print collab watcher config as JSON
node dist/index.js --help  # usage + env overview (printed to stderr)
```

Run a single test (test build is separate from `dist/`):

```bash
npx tsc -p tsconfig.test.json && node --test --test-name-pattern "self" dist-tests/tests/*.test.js
```

If you delete a test file, remove `dist-tests/` first: `tsc` does not clean stale output, and `node --test dist-tests/tests/*.test.js` would run the deleted tests' old JS.

## Architecture

The server is layered so that Drive logic is independent of MCP wiring, and MCP wiring is testable against a mock:

```
src/index.ts          CLI dispatch: `auth` | `auth-status` | `collab-status` | `collab-check` | default stdio server
src/config.ts         Env/.env loading + path resolution
src/auth/oauth.ts     OAuth 2.0 desktop flow, token persistence, authorized client
src/drive/service.ts  GoogleDriveService — Drive API v3 wrapper (DriveServiceInterface)
src/collab/           Drive-collab watcher: watch-marked projects + incremental change events
src/mcp/server.ts     createDriveMcpServer(driveService, collabService?) — 16 tools + 2 resources
collab-kit/           Drive Collab skill, protocol v2 and JSON templates (uploaded to agent-collab/)
```

- **`src/index.ts`**: Thin entry point. Loads config, dispatches subcommands, otherwise builds `GoogleDriveService` from an authorized client, builds the `CollabWatcher`, connects `createDriveMcpServer` to `StdioServerTransport`, starts the **continuous** collab scan when `GDRIVE_COLLAB_AUTOSTART` is on, and handles SIGINT/SIGTERM shutdown plus stdin EOF (StdioServerTransport never fires `onclose` on EOF). There is no wake hook and no on-demand/idle-suspend mode; the scan timer is referenced. `collab-check` (CLI-only) runs exactly one `tickOnce()` and prints `{ events, status }` as JSON — it is the cheap check a scheduled task/Routine runs, because a desktop client cannot be woken by an MCP server push. Transports are injectable at the server level (tests connect an `InMemoryTransport` to the server returned by `createDriveMcpServer`).

- **`src/config.ts`**: `loadConfig()` reads `process.env` (which always wins), then a `.env` in CWD (zero-dependency parser), resolving `GDRIVE_CREDENTIALS_PATH` / `GDRIVE_TOKEN_PATH` / `GDRIVE_OAUTH_PORT` / `GDRIVE_MAX_READ_BYTES`. Default file resolution prefers `./credentials.json` and `./token.json` in CWD, falling back to `~/.config/gdrive-mcp/`. `~` is expanded manually.

- **`src/auth/oauth.ts`**: Two entry points — `runInteractiveAuth()` starts a one-shot `http.Server` on `127.0.0.1:<port>/oauth2callback`, validates a random `state` (CSRF), exchanges the code, and writes the token; `loadAuthorizedClient()` reads the persisted token and registers an `oauth2Client.on("tokens", ...)` listener that re-persists refreshed access tokens. `persistToken()` merges with the existing file so a `refresh_token` omitted on refresh is preserved; files are written mode `0600` into a `0700` directory. The scope is `https://www.googleapis.com/auth/drive` (`DRIVE_SCOPES`).

  Because Google issues 7-day refresh tokens for External + Testing apps and never reports that deadline, `persistToken()` also stores a non-Google field `gdrive_refresh_issued_at` in `token.json`. `checkAuthStatus()` derives `refreshTokenExpiresAt` / `refreshTokenDaysLeft` / `needsReauth` from it. Tokens without the field report `refreshTokenExpiryKnown: false` and are never dated from file mtime — every token refresh rewrites the file, so mtime is not the issue time and would push the estimate into the future. Startup and `auth-status` prompt for one re-auth to start tracking. `refreshTokenTtlDays = 0` disables the estimate.

- **`src/drive/service.ts`**: All Drive API calls. `DriveServiceInterface` is the contract the MCP layer depends on — tests implement it directly, so any new Drive capability means updating the interface, `GoogleDriveService`, **and** `MockDriveService` in the test file. Key behaviors:
  - `searchFiles()` composes Drive v3 `q` clauses from `query` / `rawQuery` / `mimeType` / `folderId` / `includeTrashed`; all user values pass through `escapeQueryValue()`. `listFolder()` is a thin wrapper ordering by `folder, name`.
  - `readFileContent()` distinguishes Google Workspace files (export via `DEFAULT_EXPORT_MIME_TYPES`: Docs→Markdown with plain-text fallback, Sheets→CSV, Slides→text, Drawings→SVG) from binary files (media download). Text MIME detection uses `isTextMimeType()`; everything else is base64. Both paths enforce `maxReadBytes` and point the agent at `gdrive_download_file` instead.
  - `downloadToLocal()` streams to disk (creating parent dirs) rather than buffering.
  - `updateFileMetadata()` resolves `moveToFolderId` into `addParents`/`removeParents` by first fetching current parents.
  - `getChangesStartPageToken()` / `listChanges()` feed the collab watcher: `changes.getStartPageToken` and a single `changes.list` page; both use `includeItemsFromAllDrives`/`supportsAllDrives`.
  - All calls set `supportsAllDrives: true` and (for lists) `includeItemsFromAllDrives: true` to cover shared drives.
  - Deliberately absent: copy, permanent delete, and permission/sharing methods. The product surface is Drive read/write + collab only.

- **`src/mcp/server.ts`**: `createDriveMcpServer(driveService: DriveServiceInterface, collabService?: CollabServiceInterface)` is a pure factory — no auth or config knowledge. Registers the `gdrive://files/{fileId}` ResourceTemplate, the `gdrive://collab/events` resource and 16 tools (10 Drive + 6 collab) with Zod `inputSchema` + MCP `annotations`. Tool handlers catch errors and return `{ isError: true, content: [...] }` rather than throwing. `gdrive_read_file` returns a native MCP `image` block for png/jpeg/webp/gif. The six `gdrive_collab_*` tools are always registered; without a collab service they return an explanatory error, so the tool list never varies. When `collabService.setNotifier` exists the factory wires it to `sendLoggingMessage`, `server.server.sendResourceUpdated({ uri: "gdrive://collab/events" })` and a `notifications/claude/channel` push (all best-effort — clients may not support them; Claude Code turns the channel notification into a model turn only when launched with `--channels <server>`). The factory declares the `experimental: {"claude/channel": {}}` capability at construction time. The factory also implements **self-write suppression**: after `gdrive_create_file` / `gdrive_update_file_content` writes a file that `collabService.isTrackedStateFile(fileId)` recognises (or before any project cache exists), it parses the payload's `updatedBy` and calls `collabService.noteSelfWrite(name)`, so the watcher never wakes the agent that just wrote `state.json`.

- **`src/collab/`**: the Drive-collab watcher — incremental change detection for projects marked in `agent-collab/projects/index.json` (`watch` array).
  - `config.ts` — `loadCollabConfig()` over `GDRIVE_COLLAB_*`: master/autostart switches, root name, interval (default 120s), notify cooldown, self-agent names, cursor path. No idle-suspend setting.
  - `store.ts` — narrow `CollabStore` (find root, list children, metadata, read/write JSON, changes start-token/list) implemented by `DriveCollabStore` over `DriveServiceInterface` and faked in tests.
  - `types.ts` — `CollabIndex`, `CollabStateFile` (`version`, `updatedBy`, `phase`, `round`, `lastEval`), `CollabChangeEvent` (carries `phase` / `round` / `evalSummary`), watch/status views, `COLLAB_PROTOCOL = 2`.
  - `watcher.ts` — `CollabWatcher`. `tickOnce()` resolves and caches the root folder, reads `index.json`, caches each watched project's `state.json` fileId (one listing per project, never again), then filters a persisted Drive `changes.list` page token down to those fileIds (fallback: one `modifiedTime` metadata read per project). It reads `state.json` only when its id appears and emits an event only when `version` increased. `updatedBy` values that mean "this machine" only advance the version (no self-notification): names from `GDRIVE_COLLAB_SELF_AGENTS` **or** the local agent file (`GDRIVE_COLLAB_AGENT_FILE`, default `~/.cache/gdrive-collab/agent.json`, `{"agent":"Claude"}` / `{"agents":[…]}`), **or** recently recorded by `noteSelfWrite` — which now also persists to `GDRIVE_COLLAB_SELF_WRITES` (`self-writes.json`, 15-minute window) so a fresh `collab-check` process still suppresses a push the MCP server or an ad-hoc publisher made minutes ago. `observeProject`/`baseline` record the last `updatedBy` per slug in `cursor.updatedBy`; notifications are coalesced per project by `GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC`. Events are kept in memory (`pendingChanges`, `waitForChanges` long-poll) and pushed through `setNotifier`. `startWatch()` starts a continuous `intervalSec` timer; `wake()` no longer exists. The cursor (page token + last versions + last `updatedBy` per project) persists to `GDRIVE_COLLAB_CURSOR` (mode `0600`); a fresh process seeds each project's `lastVersion` from that cursor before baselining, so a version that landed while no watcher was running is still reported once. Do not add a whole-tree scan here: the contract is one changes call per tick.
  - `isTrackedStateFile()` returns true for any cached `state.json` id, and also when no project cache exists yet (a just-published project would otherwise never teach the watcher its `updatedBy`). Parsing one JSON body is cheap; the gate is only an optimisation.

- **`collab-kit/`**: `SKILL.md` is the operational manual for the recursive-optimization loop (publish → pull → modify → test → eval → push with `state.json` last → handoff → other side verifies and continues → converge by agent judgment). `_protocol.md` is the authoritative protocol v2 (Drive layout, `project.json` goal/testCommand/metric, `state.json` phase/round/lastEval/owner/locks, `evals/<round>-<stamp>-<agent>.json`, manifest, three-way pull/push, lease locks, conflicts, watch/notification, self-write suppression). Templates live in `templates/`. Any change to the on-Drive contract must update both documents (and, if the watcher reads new state fields, `types.ts`/`watcher.ts`).

## Critical conventions

- **Never write to stdout.** Stdout is the JSON-RPC channel; every log/diagnostic in this codebase goes to `console.error` (stderr). The only exceptions are CLI subcommands that print their result as JSON (`collab-status`, `collab-check`), which never run in server mode. Breaking this corrupts the MCP session.
- **ESM + NodeNext**: `package.json` has `"type": "module"` and relative imports must carry `.js` extensions (e.g. `./auth/oauth.js`) even from `.ts` files.
- **Tool contract is asserted by tests**: `tests/server.test.ts` compares the exact sorted list of 16 tool names and exercises both resources. Adding/renaming/removing a tool requires updating that assertion. New Drive tools need a matching method on `DriveServiceInterface` and `MockDriveService`; collab tools go through `CollabServiceInterface` and `MockCollabService`. The collab resource ID (`gdrive://collab/events`) is also referenced in the server factory's notifier wiring.
- **Collab tests use fakes, not the network**: `tests/collab.test.ts` drives `CollabWatcher.tickOnce()` with a `FakeStore` (canned index/state/changes feed) and a temp cursor path: baseline on first tick, one event per version bump, cooldown coalescing, self-agent and `noteSelfWrite` suppression, phase/round/eval propagation, metadata fallback, watch marking, and the long-poll waiter. `tests/authStatus.test.ts` covers the refresh-token expiry estimate against temp credential/token files.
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
| `GDRIVE_COLLAB_ENABLED` / `GDRIVE_COLLAB_AUTOSTART` | `1` / `1` | Master switch / start the continuous collab scan with the MCP server |
| `GDRIVE_COLLAB_ROOT` | `agent-collab` | Drive folder holding `projects/index.json` and the published projects |
| `GDRIVE_COLLAB_INTERVAL_SEC` | `120` | Collab change-detection interval |
| `GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC` | `30` | Minimum gap between notifications for the same project (events are still recorded) |
| `GDRIVE_COLLAB_SELF_AGENTS` | unset | Comma-separated `updatedBy` names that mean "this machine"; merged with the agent file, their pushes advance the version without notifying |
| `GDRIVE_COLLAB_AGENT_FILE` | `~/.cache/gdrive-collab/agent.json` | Local identity file (`agent` / `agents`) naming this machine's agents |
| `GDRIVE_COLLAB_SELF_WRITES` | `~/.cache/gdrive-collab/self-writes.json` | Cross-process record of recent local writes (15-minute window) |
| `GDRIVE_COLLAB_CURSOR` | `~/.cache/gdrive-collab/cursor.json` (`%LOCALAPPDATA%` on Windows) | Persisted Drive changes page token + last seen versions (mode `0600`) |
