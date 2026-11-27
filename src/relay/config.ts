import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RelayRepoConfig {
  /** HTTPS clone URL, or "owner/name" (GitHub). Optional for seed-only entries. */
  remote?: string;
  /** GitHub owner used when creating a repository in seed mode. */
  owner?: string;
  /** Branch used for quick submissions and for inference; defaults to origin/HEAD. */
  defaultBranch?: string;
  /** Test command run with the repo as cwd (e.g. "node --test test/"). */
  test?: string;
  testTimeoutSec?: number;
  /** Extra branches that must never be pushed to (main/master are always protected). */
  protectedBranches?: string[];
}

export type RelayPushMode = "relay-branch" | "never";

export interface RelayConfig {
  enabled: boolean;
  autoStart: boolean;
  driveRootName: string;
  intervalSec: number;
  workdir: string;
  push: RelayPushMode;
  allowRepoCreate: boolean;
  maxSubmissionsPerRun: number;
  testTimeoutSec: number;
  maxLogBytes: number;
  /** Per-file cap applied before downloading a submission file. */
  maxFileBytes: number;
  /**
   * How long a receiver may hold a submission before another receiver considers
   * it abandoned. Drive has no compare-and-set, so this lease plus the local
   * lock file is what keeps two watchers off the same submission.
   */
  claimLeaseSec: number;
  /**
   * Plugin wake-up mode only: how long the in-process watcher may sit idle
   * (no MCP request) before it suspends its timer. 0 = never suspend.
   */
  idleSuspendSec: number;
  gitToken?: string;
  gitUserName: string;
  gitUserEmail: string;
  repos: Record<string, RelayRepoConfig>;
  configPath?: string;
  warnings: string[];
}

interface RawRelayConfig {
  enabled?: boolean;
  autoStart?: boolean;
  driveRootName?: string;
  intervalSec?: number;
  workdir?: string;
  push?: RelayPushMode;
  allowRepoCreate?: boolean;
  maxSubmissionsPerRun?: number;
  testTimeoutSec?: number;
  maxLogBytes?: number;
  maxFileBytes?: number;
  claimLeaseSec?: number;
  /** Seconds; a quoted number is accepted because hand-written JSON often has one. */
  idleSuspendSec?: number | string;
  gitName?: string;
  gitEmail?: string;
  repos?: Record<string, RelayRepoConfig>;
}

const DEFAULT_ROOT_NAME = "patch-relay";

function defaultWorkdir(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "gdrive-relay");
  }
  return path.join(os.homedir(), ".cache", "gdrive-relay");
}

function expandHome(value: string): string {
  return value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
}

/**
 * relay.config.json shipped next to the server (dist/relay/config.js → package
 * root). An MCP client may start the server with any working directory, so the
 * config that belongs to this installation must not depend on cwd.
 */
function packageRootConfigPath(): string | undefined {
  try {
    // dist/relay/config.js → dist → root; dist-tests/src/relay/config.js → the
    // same root three levels up. Walk a few levels instead of hard-coding one
    // depth, but stop before reaching a parent of the package (node_modules).
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 4; depth++) {
      const candidate = path.join(dir, "relay.config.json");
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function resolveConfigPath(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  if (env.GDRIVE_RELAY_CONFIG) {
    const candidate = expandHome(env.GDRIVE_RELAY_CONFIG);
    if (fs.existsSync(candidate)) return candidate;
    return candidate; // surface the missing path in a warning instead of silently ignoring it
  }
  const local = path.resolve(cwd, "relay.config.json");
  if (fs.existsSync(local)) return local;
  const shipped = packageRootConfigPath();
  if (shipped) return shipped;
  const user = path.join(os.homedir(), ".config", "gdrive-mcp", "relay.config.json");
  if (fs.existsSync(user)) return user;
  return undefined;
}

function readRawConfig(configPath: string | undefined, warnings: string[]): RawRelayConfig {
  if (!configPath) return {};
  // loadRelayConfig already reported a missing GDRIVE_RELAY_CONFIG target.
  if (!fs.existsSync(configPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as RawRelayConfig;
    return parsed ?? {};
  } catch (err) {
    warnings.push(
      `Could not read relay config "${configPath}": ${err instanceof Error ? err.message : String(err)}`
    );
    return {};
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Like parsePositiveInt but 0 is a meaningful value (disables the feature).
 * Fractions are kept: parseInt("0.5") would truncate to 0, which is the
 * sentinel for "never suspend" — the opposite of what the value asks for.
 */
function parseNonNegativeNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

export function normalizeRemote(remote: string): string {
  if (/^https?:\/\//i.test(remote) || /^git@/i.test(remote)) return remote;
  if (/^[\w.-]+\/[\w.-]+$/.test(remote)) return `https://github.com/${remote}.git`;
  return remote;
}

/**
 * Relay settings come from relay.config.json (repos, policy) plus env
 * overrides. The git token is never written to disk by this project; it is
 * read from the environment only.
 */
export function loadRelayConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): RelayConfig {
  const warnings: string[] = [];
  const configPath = resolveConfigPath(env, cwd);
  if (env.GDRIVE_RELAY_CONFIG && !fs.existsSync(expandHome(env.GDRIVE_RELAY_CONFIG))) {
    warnings.push(`GDRIVE_RELAY_CONFIG points to a missing file: ${env.GDRIVE_RELAY_CONFIG}`);
  }
  const raw = readRawConfig(configPath, warnings);

  // Null prototype: a repo slug like "__proto__" must not touch Object.prototype.
  const repos: Record<string, RelayRepoConfig> = Object.create(null);
  for (const [slug, repo] of Object.entries(raw.repos ?? {})) {
    if (!repo || (typeof repo.remote !== "string" && typeof repo.owner !== "string")) {
      warnings.push(`Relay repo "${slug}" has neither a remote nor an owner; skipping it.`);
      continue;
    }
    repos[slug] = {
      ...repo,
      remote: repo.remote && repo.remote.trim() !== "" ? normalizeRemote(repo.remote) : undefined,
      protectedBranches: repo.protectedBranches ?? [],
    };
  }

  const token =
    env.GDRIVE_RELAY_GIT_TOKEN?.trim() ||
    env.GITHUB_TOKEN?.trim() ||
    env.GH_TOKEN?.trim() ||
    undefined;

  const pushRaw = (env.GDRIVE_RELAY_PUSH ?? raw.push ?? "relay-branch").trim().toLowerCase();
  const push: RelayPushMode = pushRaw === "never" ? "never" : "relay-branch";

  return {
    enabled: parseBool(env.GDRIVE_RELAY_ENABLED, raw.enabled ?? true),
    autoStart: parseBool(env.GDRIVE_RELAY_AUTOSTART, raw.autoStart ?? true),
    driveRootName: (env.GDRIVE_RELAY_ROOT ?? raw.driveRootName ?? DEFAULT_ROOT_NAME).trim() || DEFAULT_ROOT_NAME,
    intervalSec: parsePositiveInt(
      env.GDRIVE_RELAY_INTERVAL_SEC,
      raw.intervalSec && raw.intervalSec > 0 ? raw.intervalSec : 60
    ),
    workdir: expandHome(env.GDRIVE_RELAY_WORKDIR ?? raw.workdir ?? defaultWorkdir()),
    push,
    allowRepoCreate: parseBool(env.GDRIVE_RELAY_ALLOW_REPO_CREATE, raw.allowRepoCreate ?? false),
    maxSubmissionsPerRun: parsePositiveInt(
      env.GDRIVE_RELAY_MAX_PER_RUN,
      raw.maxSubmissionsPerRun && raw.maxSubmissionsPerRun > 0 ? raw.maxSubmissionsPerRun : 3
    ),
    testTimeoutSec: parsePositiveInt(
      env.GDRIVE_RELAY_TEST_TIMEOUT_SEC,
      raw.testTimeoutSec && raw.testTimeoutSec > 0 ? raw.testTimeoutSec : 900
    ),
    maxLogBytes: parsePositiveInt(
      env.GDRIVE_RELAY_MAX_LOG_BYTES,
      raw.maxLogBytes && raw.maxLogBytes > 0 ? raw.maxLogBytes : 1024 * 1024
    ),
    maxFileBytes: parsePositiveInt(
      env.GDRIVE_RELAY_MAX_FILE_BYTES,
      raw.maxFileBytes && raw.maxFileBytes > 0 ? raw.maxFileBytes : 2 * 1024 * 1024 * 1024
    ),
    claimLeaseSec: parsePositiveInt(
      env.GDRIVE_RELAY_CLAIM_LEASE_SEC,
      raw.claimLeaseSec && raw.claimLeaseSec > 0 ? raw.claimLeaseSec : 900
    ),
    idleSuspendSec: parseNonNegativeNumber(
      env.GDRIVE_RELAY_IDLE_SUSPEND_SEC,
      // Accept a quoted number too: JSON typos should not silently mean 300.
      parseNonNegativeNumber(
        raw.idleSuspendSec === undefined ? undefined : String(raw.idleSuspendSec),
        300
      )
    ),
    gitToken: token,
    gitUserName: env.GDRIVE_RELAY_GIT_NAME ?? raw.gitName ?? "gdrive-relay",
    gitUserEmail: env.GDRIVE_RELAY_GIT_EMAIL ?? raw.gitEmail ?? "gdrive-relay@localhost",
    repos,
    configPath,
    warnings,
  };
}

/** Redacted view of the config, safe to return through an MCP tool. */
export function describeRelayConfig(config: RelayConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    autoStart: config.autoStart,
    driveRootName: config.driveRootName,
    intervalSec: config.intervalSec,
    workdir: config.workdir,
    push: config.push,
    allowRepoCreate: config.allowRepoCreate,
    maxSubmissionsPerRun: config.maxSubmissionsPerRun,
    testTimeoutSec: config.testTimeoutSec,
    maxLogBytes: config.maxLogBytes,
    maxFileBytes: config.maxFileBytes,
    claimLeaseSec: config.claimLeaseSec,
    idleSuspendSec: config.idleSuspendSec,
    gitTokenConfigured: Boolean(config.gitToken),
    configPath: config.configPath ?? null,
    repos: Object.keys(config.repos),
    warnings: config.warnings,
  };
}
