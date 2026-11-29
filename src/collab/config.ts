import os from "node:os";
import path from "node:path";

export interface CollabConfig {
  enabled: boolean;
  autoStart: boolean;
  /** Drive folder holding `projects/`, `_protocol.md`, ... */
  rootName: string;
  /** Poll interval for incremental change detection. */
  intervalSec: number;
  /** Do not send a second notification for the same project within this window. */
  notifyCooldownSec: number;
  /**
   * `state.json` writers that count as this machine (`updatedBy`). Changes made
   * by these agents are recorded but never notified, so the local agent is not
   * woken by its own pushes.
   */
  selfAgents: string[];
  /** Where the Drive changes page token and last-seen versions are kept. */
  cursorPath: string;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  return fallback;
}

function parseNonNegative(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function expandHome(filePath: string): string {
  if (filePath.startsWith("~/")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return path.resolve(filePath);
}

function defaultWorkdir(): string {
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? os.homedir(), "gdrive-collab");
  }
  return path.join(os.homedir(), ".cache", "gdrive-collab");
}

export function loadCollabConfig(env: NodeJS.ProcessEnv = process.env): CollabConfig {
  const selfAgents = (env.GDRIVE_COLLAB_SELF_AGENTS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

  return {
    enabled: parseBool(env.GDRIVE_COLLAB_ENABLED, true),
    autoStart: parseBool(env.GDRIVE_COLLAB_AUTOSTART, true),
    rootName: (env.GDRIVE_COLLAB_ROOT ?? "agent-collab").trim() || "agent-collab",
    intervalSec: parseNonNegative(env.GDRIVE_COLLAB_INTERVAL_SEC, 120) || 120,
    notifyCooldownSec: parseNonNegative(env.GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC, 30),
    selfAgents,
    cursorPath: expandHome(
      env.GDRIVE_COLLAB_CURSOR ?? path.join(defaultWorkdir(), "cursor.json")
    ),
  };
}

export function describeCollabConfig(config: CollabConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    autoStart: config.autoStart,
    rootName: config.rootName,
    intervalSec: config.intervalSec,
    notifyCooldownSec: config.notifyCooldownSec,
    selfAgents: config.selfAgents,
    cursorPath: config.cursorPath,
  };
}
