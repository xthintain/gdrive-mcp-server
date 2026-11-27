#!/usr/bin/env node
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  checkAuthStatus,
  loadAuthorizedClient,
  runInteractiveAuth,
} from "./auth/oauth.js";
import { loadConfig, type AppConfig } from "./config.js";
import { GoogleDriveService } from "./drive/service.js";
import { createDriveMcpServer } from "./mcp/server.js";
import { attachRelayWake } from "./mcp/wake.js";
import { spawnCommandRunner } from "./relay/command.js";
import { describeRelayConfig, loadRelayConfig, type RelayConfig } from "./relay/config.js";
import { RelayEngine } from "./relay/engine.js";
import { GitWorkspace } from "./relay/git.js";
import { RelayService } from "./relay/service.js";
import { DriveRelayStore } from "./relay/store.js";

function printHelp(): void {
  console.error(`gdrive-mcp-server - Standard MCP Server for Google Drive (OAuth 2.0, Read/Write)

Usage:
  gdrive-mcp-server               Start the MCP server over stdio (for local agents)
  gdrive-mcp-server auth          Run interactive OAuth 2.0 browser authorization
  gdrive-mcp-server auth-status   Inspect credentials & token status
  gdrive-mcp-server relay         Run one patch-relay automation cycle
  gdrive-mcp-server relay --watch Watch Drive and process submissions every interval
  gdrive-mcp-server relay --status  Print relay config, loop state and submissions
  gdrive-mcp-server --help        Show this help message

Environment Variables:
  GDRIVE_CREDENTIALS_PATH   Path to Google Cloud OAuth 2.0 Desktop credentials JSON
  GDRIVE_TOKEN_PATH         Path to store/load OAuth 2.0 token JSON (chmod 600)
  GDRIVE_OAUTH_PORT         Localhost callback port during auth (default: 3456)
  GDRIVE_MAX_READ_BYTES     Max inline read size in bytes (default: 10485760)
  GDRIVE_REFRESH_TOKEN_TTL_DAYS   Refresh token lifetime guess (default: 7; 0 disables)
  GDRIVE_REFRESH_WARNING_DAYS     Warn when fewer days than this remain (default: 2)

Relay (patch-relay microservice):
  GDRIVE_RELAY_CONFIG       relay.config.json path (else ./relay.config.json,
                            the server directory, or ~/.config/gdrive-mcp/)
  GDRIVE_RELAY_ENABLED      Master switch (default: on)
  GDRIVE_RELAY_AUTOSTART    Start the watcher with the MCP server (default: on)
  GDRIVE_RELAY_ROOT         Drive folder name (default: patch-relay)
  GDRIVE_RELAY_INTERVAL_SEC Check interval (default: 60)
  GDRIVE_RELAY_WORKDIR      Local clones / patches / logs directory
  GDRIVE_RELAY_PUSH         relay-branch (default) | never
  GDRIVE_RELAY_ALLOW_REPO_CREATE  Allow seed mode to create GitHub repos (default: off)
  GDRIVE_RELAY_IDLE_SUSPEND_SEC   Plugin mode: poll only while requests arrive; 0 = never pause
  GDRIVE_RELAY_GIT_TOKEN    GitHub token for push/repo creation (env only, never written)
`);
}

function createRelayService(drive: GoogleDriveService, relayConfig: RelayConfig): RelayService {
  const runner = spawnCommandRunner(Math.max(relayConfig.maxLogBytes * 2, 1024 * 1024));
  const store = new DriveRelayStore(drive);
  const git = new GitWorkspace(
    runner,
    relayConfig.gitToken,
    { name: relayConfig.gitUserName, email: relayConfig.gitUserEmail },
    { hooksPath: path.join(relayConfig.workdir, "git-hooks-empty") }
  );
  const engine = new RelayEngine({
    store,
    git,
    runner,
    config: relayConfig,
    log: (line) => console.error(line),
  });
  return new RelayService(engine, relayConfig);
}

async function runRelayCli(appConfig: AppConfig, args: string[]): Promise<void> {
  const relayConfig = loadRelayConfig();
  for (const warning of relayConfig.warnings) console.error(`[relay] ${warning}`);

  const authClient = loadAuthorizedClient(appConfig);
  const drive = new GoogleDriveService(authClient, appConfig.maxReadBytes);
  const service = createRelayService(drive, relayConfig);

  if (args.includes("--status")) {
    const [status, submissions] = await Promise.all([
      Promise.resolve(service.status()),
      service.listSubmissions(),
    ]);
    console.log(JSON.stringify({ status, submissions }, null, 2));
    return;
  }

  if (!relayConfig.enabled) {
    console.error(
      "[relay] disabled: set GDRIVE_RELAY_ENABLED=1 or set enabled to true in relay.config.json"
    );
    process.exitCode = 1;
    return;
  }

  if (args.includes("--watch")) {
    service.startWatch();
    console.error(
      `[relay] watching "${relayConfig.driveRootName}" every ${relayConfig.intervalSec}s (Ctrl-C to stop)`
    );
    await new Promise<void>((resolve) => {
      const stop = () => {
        service.stopWatch();
        // Give the in-flight check a chance to finish, but never block Ctrl-C
        // for longer than the grace period.
        const grace = setTimeout(() => process.exit(0), 10_000);
        grace.unref();
        void service.drain().finally(() => {
          clearTimeout(grace);
          resolve();
        });
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    return;
  }

  const result = await service.checkNow({ wait: true });
  console.log(
    JSON.stringify({ config: describeRelayConfig(relayConfig), run: result }, null, 2)
  );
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

  if (command === "relay") {
    await runRelayCli(config, process.argv.slice(3));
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

  // Default: start MCP server over stdio.
  // Never write non-protocol output to stdout!
  const authClient = loadAuthorizedClient(config);
  const driveService = new GoogleDriveService(authClient, config.maxReadBytes);

  const relayConfig = loadRelayConfig();
  const relayService = relayConfig.enabled
    ? createRelayService(driveService, relayConfig)
    : undefined;

  const server = createDriveMcpServer(driveService, relayService);
  const transport = new StdioServerTransport();

  // Plugin wake-up: the relay polls only while this server is being used, and
  // suspends its timer after `idleSuspendSec` without an MCP request.
  if (relayService) attachRelayWake(transport, relayService);

  await server.connect(transport);
  console.error("[gdrive-mcp] Server running on stdio.");
  warnIfAuthorizationAges(config);

  for (const warning of relayConfig.warnings) console.error(`[relay] ${warning}`);
  if (relayService) {
    const configuredRepos = Object.keys(relayConfig.repos).length;
    if (relayConfig.autoStart && relayConfig.configPath && configuredRepos > 0) {
      relayService.startWatch({ onDemand: true });
      const behaviour =
        relayConfig.idleSuspendSec > 0
          ? `while requests arrive and suspends after ${relayConfig.idleSuspendSec}s idle`
          : `while requests arrive and never suspends on idle`;
      console.error(
        `[relay] wakes with this plugin: "${relayConfig.driveRootName}" is checked every ` +
          `${relayConfig.intervalSec}s ${behaviour} (${configuredRepos} repo(s) configured)`
      );
    } else if (configuredRepos === 0) {
      console.error(
        "[relay] no repos configured in relay.config.json - tools are available but nothing is watched"
      );
    }
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.error("[gdrive-mcp] Shutting down...");
    relayService?.stopWatch();
    if (relayService) {
      // Do not kill `git am`/tests mid-submission: that leaves the submission
      // claimed until its lease expires. Wait a bounded time instead.
      const grace = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        timer.unref();
      });
      await Promise.race([relayService.drain(), grace]);
    }
    await server.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // A client that closes stdin (EOF) without a signal would otherwise leave a
  // ref'd continuous watch — switched on by gdrive_relay_watch_start — keeping
  // this process alive with nobody attached.
  process.stdin.on("end", () => void shutdown());
}

main().catch((err) => {
  console.error("[gdrive-mcp] Fatal error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
