/**
 * Shared types for the patch-relay automation. The protocol document lives in
 * the Drive folder (`patch-relay/_protocol.md`) and in the patch-relay skill;
 * these types mirror it.
 */

export type SubmissionMode = "quick" | "series" | "bundle" | "seed";

export type SenderState = "packaged" | "uploaded" | "acknowledged" | "resend_requested";

export type ReceiverState =
  | "received"
  | "verified"
  | "tested"
  | "repo_created"
  | "pushed"
  | "applied"
  | "rejected"
  | "needs_human";

/** States after which the automation must not touch a submission again. */
export const TERMINAL_AUTOMATION_STATES: ReadonlySet<string> = new Set([
  "applied",
  "rejected",
  "needs_human",
]);

export interface StatusEvent {
  at: string;
  by: string;
  side: "sender" | "receiver";
  state: string;
  message?: string;
}

export interface StatusDoc {
  protocol: number;
  submission: string;
  state: string | null;
  updatedAt?: string;
  updatedBy?: string;
  updatedBySide?: string;
  events: StatusEvent[];
}

export interface ManifestFile {
  name: string;
  bytes: number;
  sha256: string;
}

export interface SubmissionManifest {
  protocol?: number;
  mode: SubmissionMode;
  repo?: string;
  remote?: string;
  branch: string;
  baseCommit?: string;
  /**
   * Tree of the base commit. A sender that cannot reach GitHub cannot know the
   * remote commit, and `git am`/seed imports rewrite commit ids while keeping
   * content; the receiver accepts the base when either the commit or this tree
   * equals the remote tip.
   */
  baseTree?: string;
  headCommit?: string;
  headTree?: string;
  commitCount?: number;
  repoName?: string;
  visibility?: string;
  files?: ManifestFile[];
  apply?: string;
  push?: string;
  createdAt?: string;
  machine?: string;
}

export interface SubmissionRow {
  repo: string;
  area: "inbox" | "applied" | "rejected";
  submission: string;
  mode?: SubmissionMode;
  state: string | null;
  updatedAt?: string;
  ageMinutes?: number;
  error?: string;
}

export interface RunResult {
  repo: string;
  submission: string;
  state: string;
  reason?: string;
  detail?: string;
}

export interface RelayRunSummary {
  runId: string;
  startedAt: string;
  finishedAt: string;
  processed: number;
  skipped: number;
  results: RunResult[];
  errors: string[];
}

export interface RelayFeedbackView {
  repo: string;
  submission: string;
  state: string | null;
  status?: StatusDoc;
  feedback?: string;
  result?: unknown;
  reject?: unknown;
  error?: string;
}
