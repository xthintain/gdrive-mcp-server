#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  checkAuthStatus,
  loadAuthorizedClient,
  runInteractiveAuth,
} from "./auth/oauth.js";
import { loadConfig, type AppConfig } from "./config.js";
import { loadCollabConfig, describeCollabConfig } from "./collab/config.js";
import { DriveCollabStore } from "./collab/store.js";
import { CollabWatcher } from "./collab/watcher.js";
import { GoogleDriveService } from "./drive/service.js";
import { createDriveMcpServer } from "./mcp/server.js";

function printHelp(): void {
  console.error(`gdrive-mcp-server - MCP server for Google Drive + Drive-collab (OAuth 2.0)

Usage:
  gdrive-mcp-server               Start the MCP server over stdio (for local agents)
  gdrive-mcp-server auth          Run interactive OAuth 2.0 browser authorization
  gdrive-mcp-server auth-status   Inspect credentials & token status
  gdrive-mcp-server collab-status Print collab watcher config as JSON
  gdrive-mcp-server collab-check  Run one change-detection pass and print events as JSON
  gdrive-mcp-server --help        Show this help message

Environment Variables:
  GDRIVE_CREDENTIALS_PATH   Path to Google Cloud OAuth 2.0 Desktop credentials JSON
  GDRIVE_TOKEN_PATH         Path to store/load OAuth 2.0 token JSON (chmod 600)
  GDRIVE_OAUTH_PORT         Localhost callback port during auth (default: 3456)
  GDRIVE_MAX_READ_BYTES     Max inline read size in bytes (default: 10485760)
  GDRIVE_REFRESH_TOKEN_TTL_DAYS   Refresh token lifetime guess (default: 7; 0 disables)
  GDRIVE_REFRESH_WARNING_DAYS     Warn when fewer days than this remain (default: 2)

Drive collab (agent-collab/):
  GDRIVE_COLLAB_ENABLED     Master switch (default: on)
  GDRIVE_COLLAB_AUTOSTART   Start the scanner with the MCP server (default: on)
  GDRIVE_COLLAB_ROOT        Drive folder name (default: agent-collab)
  GDRIVE_COLLAB_INTERVAL_SEC  Scan interval (default: 120)
  GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC  Per-project notification cooldown (default: 30)
  GDRIVE_COLLAB_SELF_AGENTS Comma-separated updatedBy names that mean "this machine"
  GDRIVE_COLLAB_AGENT_FILE  Local identity file ({"agent":"Claude"} / {"agents":[...]})
  GDRIVE_COLLAB_SELF_WRITES Cross-process record of recent local writes
  GDRIVE_COLLAB_CURSOR      Persisted changes cursor path
`);
}

/**
 * Testing-mode refresh tokens die after ~7 days and Google gives no warning,
 * so surface an estimate in the MCP client's log before calls start failing.
 */
function warnIfAuthorizationAges(config: AppConfig): void {
  const status = checkAuthStatus(config);

  if (status.needsReauth) {
    console.error(
      "[gdrive-mcp] Warning: stored authorization looks unusable (missing or expired refresh token). " +
        'Run "npm run auth" if Drive calls start failing with invalid_grant.'
    );
    return;
  }

  if (status.refreshTokenExpiringSoon) {
    console.error(
      `[gdrive-mcp] Reminder: refresh token expires in ~${status.refreshTokenDaysLeft} day(s) ` +
        `(estimated ${status.refreshTokenExpiresAt}). Run "npm run auth" to renew it.`
    );
    return;
  }

  if (
    status.hasRefreshToken &&
    status.refreshTokenTtlDays > 0 &&
    !status.refreshTokenExpiryKnown
  ) {
    console.error(
      '[gdrive-mcp] Reminder: refresh-token expiry is unknown (token predates tracking). ' +
        'Run "npm run auth" once to enable the 7-day reminder.'
    );
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const config = loadConfig();

  if (command === "--help" || command === "-h" || command === "help") {
    printHelp();
    return;
  }

  if (command === "auth") {
    await runInteractiveAuth(config);
    return;
  }

  if (command === "auth-status") {
    const status = checkAuthStatus(config);
    console.error(JSON.stringify(status, null, 2));
    if (status.needsReauth) {
      console.error('[gdrive-mcp] Re-authorization required: run "npm run auth".');
    } else if (status.refreshTokenExpiringSoon) {
      console.error(
        `[gdrive-mcp] Refresh token expires in ~${status.refreshTokenDaysLeft} day(s): run "npm run auth" to renew.`
      );
    } else if (
      status.hasRefreshToken &&
      status.refreshTokenTtlDays > 0 &&
      !status.refreshTokenExpiryKnown
    ) {
      console.error(
        '[gdrive-mcp] Refresh-token expiry is unknown (token predates tracking): run "npm run auth" once to enable reminders.'
      );
    }
    process.exitCode = status.needsReauth ? 1 : 0;
    return;
  }

  if (command === "collab-status") {
    console.log(JSON.stringify(describeCollabConfig(loadCollabConfig()), null, 2));
    return;
  }

  // One detection pass against the persisted cursor. Built for clients that
  // cannot be woken by a server push (Claude Desktop): a scheduled task runs
  // this, and only a non-empty event list is worth a model turn.
  if (command === "collab-check") {
    const collabConfig = loadCollabConfig();
    if (!collabConfig.enabled) {
      console.log(JSON.stringify({ events: [], disabled: true }, null, 2));
      return;
    }
    try {
      const authClient = loadAuthorizedClient(config);
      const driveService = new GoogleDriveService(authClient, config.maxReadBytes);
      const watcher = new CollabWatcher(
        new DriveCollabStore(driveService),
        collabConfig,
        (line) => console.error(line)
      );
      const events = await watcher.tickOnce();
      console.log(JSON.stringify({ events, status: watcher.status() }, null, 2));
    } catch (err) {
      console.error(
        `[collab-check] ${err instanceof Error ? err.message : String(err)}`
      );
      process.exitCode = 1;
    }
    return;
  }

  // Default: start MCP server over stdio.
  // Never write non-protocol output to stdout!
  const authClient = loadAuthorizedClient(config);
  const driveService = new GoogleDriveService(authClient, config.maxReadBytes);

  const collabConfig = loadCollabConfig();
  const collabService = collabConfig.enabled
    ? new CollabWatcher(
        new DriveCollabStore(driveService),
        collabConfig,
        (line) => console.error(line)
      )
    : undefined;

  const server = createDriveMcpServer(driveService, collabService);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  console.error("[gdrive-mcp] Server running on stdio.");
  warnIfAuthorizationAges(config);

  if (collabService) {
    if (collabConfig.autoStart) {
      collabService.startWatch();
      console.error(
        `[collab] scanning "${collabConfig.rootName}" every ${collabConfig.intervalSec}s`
      );
    }
  } else {
    console.error("[collab] watcher disabled (GDRIVE_COLLAB_ENABLED=0)");
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.error("[gdrive-mcp] Shutting down...");
    collabService?.stopWatch();
    await server.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // A client that closes stdin (EOF) without a signal would otherwise leave the
  // process alive with nobody attached (StdioServerTransport never fires
  // onclose on EOF).
  process.stdin.on("end", () => void shutdown());
}

main().catch((err) => {
  console.error("[gdrive-mcp] Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
