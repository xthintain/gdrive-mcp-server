import fs from "node:fs";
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
   * woken by its own pushes. Values come from `GDRIVE_COLLAB_SELF_AGENTS` and
   * from {@link agentFilePath}.
   */
  selfAgents: string[];
  /**
   * Local identity file (`{"agent":"Claude"}` or `{"agents":["…"]}`). It names
   * this machine's agents in one place, so every process — the MCP server, a
   * one-shot `collab-check`, an ad-hoc publisher — agrees on what "self" means.
   */
  agentFilePath: string;
  /**
   * Records the `updatedBy` names this machine wrote recently, with timestamps.
   * Shared by every local process, so the scheduled `collab-check` still knows
   * a push the MCP server made minutes ago was ours.
   */
  selfWritePath: string;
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

/** Names in the local identity file; a missing or malformed file means "none". */
function readAgentNames(filePath: string): string[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const names: string[] = [];
    const push = (value: unknown): void => {
      if (typeof value === "string" && value.trim()) names.push(value.trim());
    };
    if (Array.isArray(parsed)) parsed.forEach(push);
    else if (typeof parsed === "string") push(parsed);
    else if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      push(record.agent);
      if (Array.isArray(record.agents)) record.agents.forEach(push);
    }
    return names;
  } catch {
    return [];
  }
}

export function loadCollabConfig(env: NodeJS.ProcessEnv = process.env): CollabConfig {
  const cursorPath = expandHome(
    env.GDRIVE_COLLAB_CURSOR ?? path.join(defaultWorkdir(), "cursor.json")
  );
  const workdir = path.dirname(cursorPath);
  const agentFilePath = env.GDRIVE_COLLAB_AGENT_FILE
    ? expandHome(env.GDRIVE_COLLAB_AGENT_FILE)
    : path.join(workdir, "agent.json");
  const selfWritePath = env.GDRIVE_COLLAB_SELF_WRITES
    ? expandHome(env.GDRIVE_COLLAB_SELF_WRITES)
    : path.join(workdir, "self-writes.json");

  const selfAgents = [
    ...(env.GDRIVE_COLLAB_SELF_AGENTS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
    ...readAgentNames(agentFilePath),
  ].filter((name, index, all) => all.indexOf(name) === index);

  return {
    enabled: parseBool(env.GDRIVE_COLLAB_ENABLED, true),
    autoStart: parseBool(env.GDRIVE_COLLAB_AUTOSTART, true),
    rootName: (env.GDRIVE_COLLAB_ROOT ?? "agent-collab").trim() || "agent-collab",
    intervalSec: parseNonNegative(env.GDRIVE_COLLAB_INTERVAL_SEC, 120) || 120,
    notifyCooldownSec: parseNonNegative(env.GDRIVE_COLLAB_NOTIFY_COOLDOWN_SEC, 30),
    selfAgents,
    agentFilePath,
    selfWritePath,
    cursorPath,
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
    agentFilePath: config.agentFilePath,
    selfWritePath: config.selfWritePath,
    cursorPath: config.cursorPath,
  };
}
