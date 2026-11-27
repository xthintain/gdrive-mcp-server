import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive"];

/**
 * Google issues refresh tokens that expire after 7 days while the OAuth
 * consent screen is in "Testing" with an "External" user type. Set this to 0
 * to disable the estimate (e.g. after switching the app to "Internal").
 */
export const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 7;
export const DEFAULT_REFRESH_WARNING_DAYS = 2;

export interface AppConfig {
  credentialsPath: string;
  tokenPath: string;
  oauthPort: number;
  maxReadBytes: number;
  refreshTokenTtlDays: number;
  refreshWarningDays: number;
}

/**
 * Minimal zero-dependency .env loader.
 * Existing process.env values always take precedence.
 */
function loadDotEnvIfPresent(cwd: string = process.cwd()): void {
  const envFile = path.join(cwd, ".env");
  if (!fs.existsSync(envFile)) {
    return;
  }

  try {
    const raw = fs.readFileSync(envFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex <= 0) {
        continue;
      }
      const key = trimmed.slice(0, eqIndex).trim();
      let value = trimmed.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (err) {
    console.error("[gdrive-mcp] Warning: failed to parse .env file:", err);
  }
}

function expandHome(filePath: string): string {
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return path.resolve(filePath);
}

function resolveDefaultFile(filename: string): string {
  const localPath = path.resolve(process.cwd(), filename);
  if (fs.existsSync(localPath)) {
    return localPath;
  }
  return path.join(os.homedir(), ".config", "gdrive-mcp", filename);
}

export function loadConfig(): AppConfig {
  loadDotEnvIfPresent();

  const credentialsPath = process.env.GDRIVE_CREDENTIALS_PATH
    ? expandHome(process.env.GDRIVE_CREDENTIALS_PATH)
    : resolveDefaultFile("credentials.json");

  const tokenPath = process.env.GDRIVE_TOKEN_PATH
    ? expandHome(process.env.GDRIVE_TOKEN_PATH)
    : resolveDefaultFile("token.json");

  const parsedPort = Number.parseInt(process.env.GDRIVE_OAUTH_PORT ?? "3456", 10);
  const oauthPort = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort < 65536
    ? parsedPort
    : 3456;

  const parsedMaxRead = Number.parseInt(
    process.env.GDRIVE_MAX_READ_BYTES ?? String(10 * 1024 * 1024),
    10
  );
  const maxReadBytes = Number.isFinite(parsedMaxRead) && parsedMaxRead > 0
    ? parsedMaxRead
    : 10 * 1024 * 1024;

  return {
    credentialsPath,
    tokenPath,
    oauthPort,
    maxReadBytes,
    refreshTokenTtlDays: parseBoundedInt(
      process.env.GDRIVE_REFRESH_TOKEN_TTL_DAYS,
      DEFAULT_REFRESH_TOKEN_TTL_DAYS,
      0,
      365
    ),
    refreshWarningDays: parseBoundedInt(
      process.env.GDRIVE_REFRESH_WARNING_DAYS,
      DEFAULT_REFRESH_WARNING_DAYS,
      0,
      365
    ),
  };
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}
