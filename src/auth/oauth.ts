import { exec } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { google } from "googleapis";
import type { Auth } from "googleapis";
import { DRIVE_SCOPES, type AppConfig } from "../config.js";

interface OAuthClientConfig {
  client_id: string;
  client_secret: string;
  redirect_uris?: string[];
}

interface GoogleCredentialsFile {
  installed?: OAuthClientConfig;
  web?: OAuthClientConfig;
}

/**
 * Extra, non-Google field persisted in token.json so we can estimate when the
 * refresh token dies. Testing-mode (External) refresh tokens expire after 7
 * days, and Google does not expose that deadline to the client.
 */
const REFRESH_ISSUED_AT_FIELD = "gdrive_refresh_issued_at";

type PersistedTokens = Auth.Credentials & {
  [REFRESH_ISSUED_AT_FIELD]?: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AuthStatus {
  credentialsFound: boolean;
  credentialsPath: string;
  tokenFound: boolean;
  tokenPath: string;
  hasRefreshToken: boolean;
  expiryDate?: string;
  isExpired?: boolean;
  /** When the current refresh token was obtained (estimated for pre-existing tokens). */
  refreshTokenIssuedAt?: string;
  /** Estimated expiry of the refresh token (issuedAt + configured TTL). */
  refreshTokenExpiresAt?: string;
  /** Whole days left until the estimated expiry. */
  refreshTokenDaysLeft?: number;
  /** True when expiry is within GDRIVE_REFRESH_WARNING_DAYS. */
  refreshTokenExpiringSoon: boolean;
  /** False when the token has no recorded issue time (predates tracking). */
  refreshTokenExpiryKnown: boolean;
  /** True when the stored authorization cannot be used without re-running auth. */
  needsReauth: boolean;
  /** The TTL used for the estimate (0 = disabled). */
  refreshTokenTtlDays: number;
}

function readClientConfig(credentialsPath: string): OAuthClientConfig {
  if (!fs.existsSync(credentialsPath)) {
    throw new Error(
      `OAuth 2.0 credentials file not found at "${credentialsPath}". ` +
        `Download your Desktop App OAuth client JSON from Google Cloud Console and place it there, ` +
        `or set GDRIVE_CREDENTIALS_PATH.`
    );
  }

  const raw = fs.readFileSync(credentialsPath, "utf8");
  const parsed = JSON.parse(raw) as GoogleCredentialsFile;
  const clientConfig = parsed.installed ?? parsed.web;

  if (!clientConfig?.client_id || !clientConfig?.client_secret) {
    throw new Error(
      `Invalid OAuth credentials file at "${credentialsPath}". ` +
        `Expected a Google Cloud OAuth 2.0 "installed" or "web" client JSON containing client_id and client_secret.`
    );
  }

  return clientConfig;
}

export function persistToken(
  tokenPath: string,
  tokens: Auth.Credentials,
  options: { now?: Date; newAuthorization?: boolean } = {}
): void {
  const now = options.now ?? new Date();
  const dir = path.dirname(tokenPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  let existing: PersistedTokens = {};
  if (fs.existsSync(tokenPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as PersistedTokens;
    } catch {
      existing = {};
    }
  }

  // Always preserve an existing refresh_token if Google omits it during an access_token refresh
  const mergedRefreshToken = tokens.refresh_token ?? existing.refresh_token;

  // A plain access-token refresh must not reset our issue-time estimate. A
  // fresh interactive authorization always does — even when Google hands back
  // the identical refresh token string, the 7-day clock restarts.
  const refreshTokenChanged =
    Boolean(options.newAuthorization) ||
    Boolean(tokens.refresh_token && tokens.refresh_token !== existing.refresh_token);

  const merged: PersistedTokens = {
    ...existing,
    ...tokens,
    refresh_token: mergedRefreshToken,
    [REFRESH_ISSUED_AT_FIELD]:
      refreshTokenChanged && mergedRefreshToken
        ? now.toISOString()
        : existing[REFRESH_ISSUED_AT_FIELD],
  };

  if (merged[REFRESH_ISSUED_AT_FIELD] === undefined) {
    delete merged[REFRESH_ISSUED_AT_FIELD];
  }

  fs.writeFileSync(tokenPath, JSON.stringify(merged, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

function createOAuth2Client(config: AppConfig, redirectUri: string): Auth.OAuth2Client {
  const clientConfig = readClientConfig(config.credentialsPath);
  return new google.auth.OAuth2(
    clientConfig.client_id,
    clientConfig.client_secret,
    redirectUri
  );
}

/**
 * Loads an authorized OAuth2Client using the persisted token file.
 * Automatically persists refreshed access tokens back to disk.
 */
export function loadAuthorizedClient(config: AppConfig): Auth.OAuth2Client {
  if (!fs.existsSync(config.tokenPath)) {
    throw new Error(
      `OAuth token not found at "${config.tokenPath}". ` +
        `Run "npm run auth" (or "gdrive-mcp-server auth") once in a terminal to authorize Google Drive access.`
    );
  }

  const redirectUri = `http://127.0.0.1:${config.oauthPort}/oauth2callback`;
  const oauth2Client = createOAuth2Client(config, redirectUri);

  const tokens = JSON.parse(fs.readFileSync(config.tokenPath, "utf8")) as Auth.Credentials;
  oauth2Client.setCredentials(tokens);

  oauth2Client.on("tokens", (newTokens) => {
    try {
      persistToken(config.tokenPath, newTokens);
      console.error("[gdrive-mcp] Refreshed OAuth 2.0 token saved.");
    } catch (err) {
      console.error("[gdrive-mcp] Failed to persist refreshed token:", err);
    }
  });

  return oauth2Client;
}

function tryOpenBrowser(url: string): void {
  const platform = process.platform;
  let command: string;

  if (platform === "darwin") {
    command = `open "${url}"`;
  } else if (platform === "win32") {
    command = `cmd /c start "" "${url.replace(/&/g, "^&")}"`;
  } else {
    command = `xdg-open "${url}"`;
  }

  exec(command, (err) => {
    if (err) {
      console.error("[gdrive-mcp] Could not auto-open browser; please open the URL manually.");
    }
  });
}

/**
 * Runs the interactive OAuth 2.0 Authorization Code flow using a local loopback server.
 */
export async function runInteractiveAuth(config: AppConfig): Promise<void> {
  const redirectUri = `http://127.0.0.1:${config.oauthPort}/oauth2callback`;
  const oauth2Client = createOAuth2Client(config, redirectUri);
  const state = crypto.randomBytes(24).toString("hex");

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: DRIVE_SCOPES,
    state,
  });

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (!req.url) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Missing request URL.");
        return;
      }

      const parsedUrl = new URL(req.url, `http://127.0.0.1:${config.oauthPort}`);
      if (parsedUrl.pathname !== "/oauth2callback") {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found.");
        return;
      }

      const errorParam = parsedUrl.searchParams.get("error");
      if (errorParam) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<h2>Authorization failed</h2><p>Google returned error: ${errorParam}</p>`);
        server.close();
        reject(new Error(`Google OAuth error: ${errorParam}`));
        return;
      }

      const returnedState = parsedUrl.searchParams.get("state");
      if (returnedState !== state) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h2>Invalid OAuth state</h2><p>Please restart the authorization command.</p>");
        server.close();
        reject(new Error("OAuth state mismatch (possible CSRF attempt)."));
        return;
      }

      const authCode = parsedUrl.searchParams.get("code");
      if (!authCode) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h2>Missing authorization code</h2>");
        server.close();
        reject(new Error("No authorization code received in callback."));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><body style='font-family:sans-serif;padding:2rem;'>" +
          "<h2>Google Drive MCP Server Authorized</h2>" +
          "<p>Authorization succeeded. You can close this browser tab and return to your terminal.</p>" +
          "</body></html>"
      );

      server.close();
      resolve(authCode);
    });

    server.on("error", (err) => {
      reject(
        new Error(
          `Failed to start local OAuth callback server on 127.0.0.1:${config.oauthPort}: ${err.message}`
        )
      );
    });

    server.listen(config.oauthPort, "127.0.0.1", () => {
      console.error("\n[gdrive-mcp] Google Drive OAuth 2.0 Authorization");
      console.error("================================================");
      console.error("1. Open the following URL in your browser to authorize access:\n");
      console.error(`   ${authUrl}\n`);
      console.error(`2. Waiting for callback on ${redirectUri} ...`);
      tryOpenBrowser(authUrl);
    });
  });

  const { tokens } = await oauth2Client.getToken(code);
  persistToken(config.tokenPath, tokens, { newAuthorization: true });

  console.error(`\n[gdrive-mcp] Authorization complete! Token saved to: ${config.tokenPath}`);
  if (!tokens.refresh_token) {
    console.error(
      "[gdrive-mcp] Warning: No refresh_token was returned. If you previously authorized this app, " +
        "revoke access at https://myaccount.google.com/permissions and re-run auth."
    );
  }
}

export function checkAuthStatus(config: AppConfig): AuthStatus {
  const credentialsFound = fs.existsSync(config.credentialsPath);
  const tokenFound = fs.existsSync(config.tokenPath);
  const ttlDays = config.refreshTokenTtlDays;

  let tokens: PersistedTokens = {};
  let hasRefreshToken = false;
  let expiryDate: string | undefined;
  let isExpired: boolean | undefined;

  if (tokenFound) {
    try {
      tokens = JSON.parse(fs.readFileSync(config.tokenPath, "utf8")) as PersistedTokens;
      hasRefreshToken = Boolean(tokens.refresh_token);
      if (typeof tokens.expiry_date === "number") {
        expiryDate = new Date(tokens.expiry_date).toISOString();
        isExpired = Date.now() >= tokens.expiry_date;
      }
    } catch {
      // Ignore parse errors and report unauthenticated state
    }
  }

  let refreshTokenIssuedAt: string | undefined;
  let refreshTokenExpiresAt: string | undefined;
  let refreshTokenDaysLeft: number | undefined;
  let refreshTokenExpiringSoon = false;
  let refreshTokenExpiryKnown = false;

  if (hasRefreshToken && ttlDays > 0) {
    // Tokens written before this field existed cannot be dated reliably: the
    // file mtime is NOT the issue time, because every access-token refresh
    // rewrites token.json. Report "unknown" instead of guessing a date that
    // would silently push the estimated expiry into the future.
    const issuedAtRaw = tokens[REFRESH_ISSUED_AT_FIELD];
    const issuedMs = issuedAtRaw ? Date.parse(issuedAtRaw) : Number.NaN;

    if (Number.isFinite(issuedMs)) {
      refreshTokenExpiryKnown = true;
      const expiresMs = issuedMs + ttlDays * DAY_MS;
      const msLeft = expiresMs - Date.now();

      refreshTokenIssuedAt = new Date(issuedMs).toISOString();
      refreshTokenExpiresAt = new Date(expiresMs).toISOString();
      refreshTokenDaysLeft = Math.max(0, Math.round(msLeft / DAY_MS));
      refreshTokenExpiringSoon =
        msLeft > 0 && msLeft <= config.refreshWarningDays * DAY_MS;
    }
  }

  const refreshTokenExpired =
    refreshTokenExpiresAt !== undefined &&
    Date.parse(refreshTokenExpiresAt) <= Date.now();

  return {
    credentialsFound,
    credentialsPath: config.credentialsPath,
    tokenFound,
    tokenPath: config.tokenPath,
    hasRefreshToken,
    expiryDate,
    isExpired,
    refreshTokenIssuedAt,
    refreshTokenExpiresAt,
    refreshTokenDaysLeft,
    refreshTokenExpiringSoon,
    refreshTokenExpiryKnown,
    needsReauth:
      !credentialsFound || !tokenFound || !hasRefreshToken || refreshTokenExpired,
    refreshTokenTtlDays: ttlDays,
  };
}
