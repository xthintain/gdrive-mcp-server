/**
 * Shapes shared by the Drive-collab watcher and the MCP layer.
 *
 * The authoritative on-Drive format lives in `agent-collab/_protocol.md`
 * (protocol v1). This module only models the parts the watcher reads.
 */

export const COLLAB_PROTOCOL = 2;

/** `agent-collab/projects/index.json` */
export interface CollabIndex {
  protocol?: number;
  /** slug → project folder id */
  projects: Record<string, string>;
  /** slugs the watcher should poll, newest marking wins */
  watch?: string[];
}

/**
 * Collaboration phase. The improving agent moves it forward after each
 * test/evaluation round; `converged` (or `blocked`) ends the recursion.
 */
export type CollabPhase = "working" | "review" | "converged" | "blocked";

/** What a round's test/evaluation produced (written by the improving agent). */
export interface CollabEval {
  at?: string;
  round?: number;
  /** Free-form verdict, typically `improved` / `converged` / `failed`. */
  status?: string;
  /** The metric being optimized, if the project defines one. */
  metric?: number | string;
  summary?: string;
  [key: string]: unknown;
}

/** The subset of `<project>/state.json` the watcher cares about. */
export interface CollabStateFile {
  protocol?: number;
  version?: number;
  updatedAt?: string;
  updatedBy?: string;
  owner?: string;
  phase?: CollabPhase;
  /** Improvement round; starts at 1 and increments per evaluated change. */
  round?: number;
  lastEval?: CollabEval;
  [key: string]: unknown;
}

export interface CollabProjectView {
  slug: string;
  folderId: string;
  watched: boolean;
  version?: number;
  updatedAt?: string;
  updatedBy?: string;
  phase?: CollabPhase;
  round?: number;
}

export interface CollabChangeEvent {
  /** Monotonic within this process; use it as a `sinceSeq` cursor. */
  seq: number;
  at: string;
  slug: string;
  /** best-effort project version the change was observed at */
  version: number;
  updatedBy?: string;
  updatedAt?: string;
  phase?: CollabPhase;
  round?: number;
  evalSummary?: string;
  summary: string;
}

export interface CollabWatchStatus {
  enabled: boolean;
  running: boolean;
  watching: boolean;
  intervalSec: number;
  startedAt?: string;
  nextTickAt?: string;
  lastTickAt?: string;
  lastError?: string;
  watchedProjects: string[];
  pendingEvents: number;
  /** Which detection path the last tick used. */
  lastDetection?: "changes-api" | "metadata-fallback" | "none";
}

export interface CollabPendingOptions {
  sinceSeq?: number;
  limit?: number;
}

export interface CollabWaitOptions extends CollabPendingOptions {
  /** Seconds to wait for the next event (0 = return immediately, max 60). */
  timeoutSec?: number;
}
