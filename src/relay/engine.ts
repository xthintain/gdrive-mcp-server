import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FOLDER_MIME_TYPE, type DriveFileMetadata } from "../drive/service.js";
import type { CommandResult, CommandRunner } from "./command.js";
import type { RelayConfig, RelayRepoConfig } from "./config.js";
import type { GitWorkspace } from "./git.js";
import { GitHubClient, parseOwnerRepo } from "./github.js";
import { capText, redactSecrets, tokenVariants } from "./redact.js";
import type { RelayStore } from "./store.js";
import {
  TERMINAL_AUTOMATION_STATES,
  type RelayFeedbackView,
  type RelayRunSummary,
  type RunResult,
  type StatusDoc,
  type StatusEvent,
  type SubmissionManifest,
  type SubmissionMode,
  type SubmissionRow,
} from "./types.js";

const STATUS_FILE = "status.json";
const FEEDBACK_FILE = "feedback.md";
const RESULT_FILE = "result.json";
const REJECT_FILE = "reject.json";
const NEEDS_HUMAN_FILE = "needs-human.json";
const LOG_FILE = "automation.log";

const QUICK_RE = /^quick_(\d{8}T\d{6}Z)_([0-9a-f]{7})_([0-9a-f]{12})_(.+)\.patch$/;
const FOLDER_RE = /^(series|bundle|seed)_[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/**
 * States the receiver may pick up. Anything else means the sender is still
 * uploading (null/packaged) or the submission is already finished.
 */
const READY_STATES: ReadonlySet<string> = new Set([
  "uploaded",
  "received",
  "verified",
  "tested",
  "repo_created",
]);

/**
 * States that mean a receiver is (or was) working on the submission. Another
 * receiver must not take it over before the claim lease runs out.
 */
const IN_PROGRESS_STATES: ReadonlySet<string> = new Set([
  "received",
  "verified",
  "tested",
  "repo_created",
  "pushed",
]);

interface EngineDeps {
  store: RelayStore;
  git: GitWorkspace;
  runner: CommandRunner;
  config: RelayConfig;
  now?: () => Date;
  hostname?: () => string;
  log?: (line: string) => void;
}

interface QuickInfo {
  base7: string;
  tree12: string;
  patchName: string;
}

interface LoadedSubmission {
  manifest: SubmissionManifest;
  quick?: QuickInfo;
  localDir: string;
}

type LoadOutcome =
  | { ok: true; loaded: LoadedSubmission }
  | { ok: false; result: RunResult };

interface Context {
  repoSlug: string;
  repoCfg?: RelayRepoConfig;
  submission: string;
  /** Sidecar prefix: `<submission>` for folders, `<quick base>.` for quick. */
  base: string;
  mode: SubmissionMode;
  folderId: string;
  containerId?: string;
  appliedId: string;
  rejectedId: string;
  files: DriveFileMetadata[];
  status: StatusDoc;
  statusName: string;
  feedbackName: string;
  logName: string;
  log: string[];
}

type FinalState = "applied" | "rejected" | "needs_human";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isFolder(file: DriveFileMetadata): boolean {
  return file.mimeType === FOLDER_MIME_TYPE;
}

function stampOf(name: string): string {
  const match = /(\d{8}T\d{6}Z)/.exec(name);
  return match ? match[1] : name;
}

function modeOf(name: string): SubmissionMode | undefined {
  if (QUICK_RE.test(name)) return "quick";
  if (name.startsWith("series_")) return "series";
  if (name.startsWith("bundle_")) return "bundle";
  if (name.startsWith("seed_")) return "seed";
  return undefined;
}

function quickBase(name: string): string {
  return name.replace(/\.patch$/, "");
}

function isTerminal(state: string | null | undefined): boolean {
  return Boolean(state && TERMINAL_AUTOMATION_STATES.has(state));
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** A Drive-provided single path segment that is safe to join onto a directory. */
function safeSegment(name: string): boolean {
  if (!name || name.length > 180) return false;
  if (name === "." || name === "..") return false;
  if (name.startsWith("-")) return false;
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name)) return false;
  if (/[. ]$/.test(name)) return false;
  if (path.win32.basename(name) !== name || path.posix.basename(name) !== name) return false;
  const stem = name.split(".")[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) return false;
  return true;
}

function validBranch(name: string): boolean {
  if (!name || name.length > 200) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/")) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.endsWith(".lock") || name.endsWith(".")) return false;
  return /^[A-Za-z0-9._/-]+$/.test(name);
}

function validRepoName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== "." && name !== ".." &&
    !name.startsWith(".") && !name.startsWith("-");
}

function assertInside(root: string, target: string): void {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(target);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`refusing to use a path outside ${resolvedRoot}: ${resolved}`);
  }
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(filePath)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

function shellInvocation(command: string): { command: string; args: string[] } {
  if (process.platform === "win32") {
    return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { command: "/bin/sh", args: ["-c", command] };
}

function short(rev: string | undefined, length = 7): string {
  return rev ? rev.slice(0, length) : "(none)";
}

function eventKey(event: StatusEvent): string {
  return `${event.at}|${event.by}|${event.state}`;
}

/** `status.json` is sender-writable; never trust `events` to be an array. */
function eventsOf(doc: StatusDoc | undefined): StatusEvent[] {
  const raw = doc?.events;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (event): event is StatusEvent =>
      Boolean(event) &&
      typeof event.at === "string" &&
      typeof event.by === "string" &&
      typeof event.state === "string" &&
      (event.side === "sender" || event.side === "receiver")
  );
}

/**
 * Own-property lookup: a repo folder named `constructor` must not resolve a config.
 * The Drive folder name is typed by the sender while the key is written by hand on
 * this machine, so a case-only difference resolves when it is unambiguous.
 */
function repoConfigOf(
  repos: Record<string, RelayRepoConfig>,
  slug: string
): RelayRepoConfig | undefined {
  if (Object.prototype.hasOwnProperty.call(repos, slug)) return repos[slug];
  const wanted = slug.toLowerCase();
  const matches = Object.keys(repos).filter((key) => key.toLowerCase() === wanted);
  return matches.length === 1 ? repos[matches[0]] : undefined;
}

/** Union of two event lists, deduplicated by (at, by, state), chronologically. */
function mergeEvents(...lists: StatusEvent[][]): StatusEvent[] {
  const seen = new Map<string, StatusEvent>();
  for (const list of lists) {
    for (const event of list) {
      const key = eventKey(event);
      if (!seen.has(key)) seen.set(key, event);
    }
  }
  return [...seen.values()].sort((a, b) => a.at.localeCompare(b.at));
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/**
 * One pass over every `<root>/<repo>/inbox`, processing the oldest ready
 * submission of every repository. Applied/rejected submissions are archived;
 * `needs_human` stays in the inbox and is never retried.
 */
export class RelayEngine {
  private readonly config: RelayConfig;

  constructor(private readonly deps: EngineDeps) {
    this.config = deps.config;
  }

  private get now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private iso(): string {
    return this.now.toISOString();
  }

  private get by(): string {
    if (this.deps.hostname) return this.deps.hostname();
    // COMPUTERNAME is Windows-only; "unknown" on two Linux hosts would let both
    // think a foreign claim was their own, so fall back to the real hostname.
    return process.env.COMPUTERNAME ?? os.hostname() ?? "unknown";
  }

  private note(line: string): void {
    this.deps.log?.(line);
  }

  private errText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private secrets(): string[] {
    return tokenVariants(this.config.gitToken);
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets());
  }

  // -------------------------------------------------------------------------
  // Public entry points
  // -------------------------------------------------------------------------

  async runOnce(): Promise<RelayRunSummary> {
    const startedAt = this.iso();
    const summary: RelayRunSummary = {
      runId: `relay-${startedAt.replace(/[-:.]/g, "")}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt,
      finishedAt: "",
      processed: 0,
      skipped: 0,
      results: [],
      errors: [],
    };

    try {
      const rootId = await this.deps.store.ensureFolder(this.config.driveRootName, "root");
      const repos = (await this.deps.store.list(rootId)).filter(isFolder);
      for (const repoFolder of repos) {
        if (summary.processed >= this.config.maxSubmissionsPerRun) break;
        try {
          await this.processRepo(repoFolder, summary);
        } catch (err) {
          const message = `${repoFolder.name}: ${this.errText(err)}`;
          summary.errors.push(message);
          this.note(`[relay] ${message}`);
        }
      }
    } catch (err) {
      summary.errors.push(this.errText(err));
      this.note(`[relay] run failed: ${this.errText(err)}`);
    }

    summary.finishedAt = this.iso();
    return summary;
  }

  async listSubmissions(filter: { repo?: string } = {}): Promise<SubmissionRow[]> {
    const rootId = await this.deps.store.ensureFolder(this.config.driveRootName, "root");
    const rows: SubmissionRow[] = [];
    const nowMs = this.now.getTime();

    for (const repoFolder of (await this.deps.store.list(rootId)).filter(isFolder)) {
      if (filter.repo && repoFolder.name !== filter.repo) continue;
      for (const area of ["inbox", "applied", "rejected"] as const) {
        const areaId = await this.deps.store.ensureFolder(area, repoFolder.id);
        for (const item of await this.deps.store.list(areaId)) {
          const mode = modeOf(item.name);
          if (!mode) continue;
          const status = await this.readStatus(areaId, item, mode);
          const updatedMs = status?.updatedAt ? Date.parse(status.updatedAt) : Number.NaN;
          rows.push({
            repo: repoFolder.name,
            area,
            submission: item.name,
            mode,
            state: status?.state ?? null,
            updatedAt: status?.updatedAt,
            ageMinutes: Number.isFinite(updatedMs)
              ? Math.max(0, Math.round((nowMs - updatedMs) / 60000))
              : undefined,
          });
        }
      }
    }

    return rows.sort((a, b) =>
      String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""))
    );
  }

  async readFeedback(repo: string, submission: string): Promise<RelayFeedbackView> {
    const rootId = await this.deps.store.ensureFolder(this.config.driveRootName, "root");
    const repoFolder = (await this.deps.store.list(rootId)).find(
      (file) => isFolder(file) && file.name === repo
    );
    if (!repoFolder) {
      return {
        repo,
        submission,
        state: null,
        error: `Repository folder "${repo}" not found under ${this.config.driveRootName}.`,
      };
    }

    for (const area of ["inbox", "applied", "rejected"] as const) {
      const areaId = await this.deps.store.ensureFolder(area, repoFolder.id);
      const items = await this.deps.store.list(areaId);
      const item = items.find((file) => file.name === submission);
      if (!item) continue;

      const mode = modeOf(item.name);
      if (!mode) break;
      const folderId = isFolder(item) ? item.id : areaId;
      const files = isFolder(item) ? await this.deps.store.list(item.id) : items;
      const prefix = mode === "quick" ? `${quickBase(item.name)}.` : "";
      const status = await this.readStatus(areaId, item, mode);

      const read = async (name: string): Promise<string | undefined> => {
        const meta = files.find((file) => file.name === `${prefix}${name}`);
        return meta ? this.deps.store.readText(meta.id) : undefined;
      };

      const feedback = await read(FEEDBACK_FILE);
      const resultText = await read(RESULT_FILE);
      const rejectText = await read(REJECT_FILE);
      const needsHumanText = await read(NEEDS_HUMAN_FILE);

      return {
        repo,
        submission,
        state: status?.state ?? null,
        status,
        feedback,
        result: resultText ? parseJson(resultText) : undefined,
        reject: rejectText
          ? parseJson(rejectText)
          : needsHumanText
            ? parseJson(needsHumanText)
            : undefined,
      };
    }

    return {
      repo,
      submission,
      state: null,
      error: "Submission not found in inbox/applied/rejected.",
    };
  }

  // -------------------------------------------------------------------------
  // Repository scan
  // -------------------------------------------------------------------------

  private async processRepo(
    repoFolder: DriveFileMetadata,
    summary: RelayRunSummary
  ): Promise<void> {
    if (!safeSegment(repoFolder.name) || !REPO_RE.test(repoFolder.name)) {
      const message = `ignoring repository folder with an unsafe name: ${JSON.stringify(repoFolder.name)}`;
      summary.errors.push(message);
      this.note(`[relay] ${message}`);
      return;
    }

    const inboxId = await this.deps.store.ensureFolder("inbox", repoFolder.id);
    const appliedId = await this.deps.store.ensureFolder("applied", repoFolder.id);
    const rejectedId = await this.deps.store.ensureFolder("rejected", repoFolder.id);

    const items = (await this.deps.store.list(inboxId))
      .filter((item) => modeOf(item.name) !== undefined)
      .filter((item) =>
        isFolder(item)
          ? FOLDER_RE.test(item.name) && safeSegment(item.name)
          : QUICK_RE.test(item.name) && safeSegment(item.name)
      )
      .sort((a, b) => stampOf(a.name).localeCompare(stampOf(b.name)));

    for (const item of items) {
      if (summary.processed >= this.config.maxSubmissionsPerRun) break;
      const mode = modeOf(item.name);
      if (!mode) continue;

      const status = await this.readStatus(inboxId, item, mode);
      const state = status?.state ?? null;

      if (isTerminal(state)) {
        summary.skipped += 1;
        if (state !== "needs_human") {
          const target = state === "applied" ? appliedId : rejectedId;
          if (mode === "quick") {
            // Terminal quick submissions stay in place; archive their files.
            await this.archiveQuick(inboxId, item.name, target);
          } else if (isFolder(item)) {
            // A crash between the status write and the move must not strand the
            // folder in inbox/ forever — retry the archive on every pass.
            try {
              await this.deps.store.move(item.id, target);
            } catch (err) {
              this.note(`[relay] ${item.name}: re-archive failed: ${this.errText(err)}`);
            }
          }
        }
        continue;
      }

      if (state === "pushed") {
        if (mode === "seed") {
          // Older builds wrote `pushed` before finish(). Seed is idempotent
          // (existing repo + our commit -> applied), so just run it again
          // instead of resuming a relay branch that seed never creates.
          this.note(`[relay] ${item.name}: re-running an interrupted seed submission`);
        } else {
          // The push already happened; only the final bookkeeping is missing.
          const ctx = isFolder(item)
            ? await this.folderContext(repoFolder, appliedId, rejectedId, item, mode, status)
            : await this.quickContext(repoFolder, inboxId, appliedId, rejectedId, item, status);
          const resumed = await this.withSubmissionLock(ctx, () => this.resumePushed(ctx));
          if (resumed.state === "skipped") {
            summary.skipped += 1;
          } else {
            summary.processed += 1;
            summary.results.push(resumed);
          }
          continue;
        }
      } else if (!state || !READY_STATES.has(state)) {
        // Still uploading (`packaged`/missing status) or an unknown state.
        summary.skipped += 1;
        continue;
      }

      const result = isFolder(item)
        ? await this.processFolderSubmission(repoFolder, appliedId, rejectedId, item, mode, status)
        : await this.processQuickSubmission(repoFolder, inboxId, appliedId, rejectedId, item, status);

      if (result.state === "skipped") {
        summary.skipped += 1;
        continue;
      }
      summary.processed += 1;
      summary.results.push(result);
    }
  }

  private async readStatus(
    areaId: string,
    item: DriveFileMetadata,
    mode: SubmissionMode
  ): Promise<StatusDoc | undefined> {
    if (isFolder(item)) {
      const meta = await this.deps.store.find(item.id, STATUS_FILE);
      return meta ? parseJson<StatusDoc>(await this.deps.store.readText(meta.id)) : undefined;
    }
    const meta = await this.deps.store.find(areaId, `${quickBase(item.name)}.${STATUS_FILE}`);
    return meta ? parseJson<StatusDoc>(await this.deps.store.readText(meta.id)) : undefined;
  }

  private newStatus(submission: string): StatusDoc {
    return { protocol: 2, submission, state: null, events: [] };
  }

  private async folderContext(
    repoFolder: DriveFileMetadata,
    appliedId: string,
    rejectedId: string,
    item: DriveFileMetadata,
    mode: SubmissionMode,
    status: StatusDoc | undefined
  ): Promise<Context> {
    return {
      repoSlug: repoFolder.name,
      repoCfg: repoConfigOf(this.config.repos, repoFolder.name),
      submission: item.name,
      base: item.name,
      mode,
      folderId: item.id,
      containerId: item.id,
      appliedId,
      rejectedId,
      files: await this.deps.store.list(item.id),
      status: status ?? this.newStatus(item.name),
      statusName: STATUS_FILE,
      feedbackName: FEEDBACK_FILE,
      logName: LOG_FILE,
      log: [],
    };
  }

  private async quickContext(
    repoFolder: DriveFileMetadata,
    inboxId: string,
    appliedId: string,
    rejectedId: string,
    item: DriveFileMetadata,
    status: StatusDoc | undefined
  ): Promise<Context> {
    const base = quickBase(item.name);
    return {
      repoSlug: repoFolder.name,
      repoCfg: repoConfigOf(this.config.repos, repoFolder.name),
      submission: item.name,
      base,
      mode: "quick",
      folderId: inboxId,
      containerId: undefined,
      appliedId,
      rejectedId,
      files: await this.deps.store.list(inboxId),
      status: status ?? this.newStatus(item.name),
      statusName: `${base}.${STATUS_FILE}`,
      feedbackName: `${base}.${FEEDBACK_FILE}`,
      logName: `${base}.${LOG_FILE}`,
      log: [],
    };
  }

  private async processFolderSubmission(
    repoFolder: DriveFileMetadata,
    appliedId: string,
    rejectedId: string,
    item: DriveFileMetadata,
    mode: SubmissionMode,
    status: StatusDoc | undefined
  ): Promise<RunResult> {
    return this.processSubmission(
      await this.folderContext(repoFolder, appliedId, rejectedId, item, mode, status)
    );
  }

  private async processQuickSubmission(
    repoFolder: DriveFileMetadata,
    inboxId: string,
    appliedId: string,
    rejectedId: string,
    item: DriveFileMetadata,
    status: StatusDoc | undefined
  ): Promise<RunResult> {
    return this.processSubmission(
      await this.quickContext(repoFolder, inboxId, appliedId, rejectedId, item, status)
    );
  }

  // -------------------------------------------------------------------------
  // Submission pipeline
  // -------------------------------------------------------------------------

  private async processSubmission(ctx: Context): Promise<RunResult> {
    if (!ctx.repoCfg) {
      const where = this.config.configPath ?? "relay.config.json";
      const hint =
        `Add an entry to ${where}. The key must be exactly the Drive folder name ` +
        `(case included):\n\n` +
        (ctx.mode === "seed"
          ? `"${ctx.repoSlug}": { "owner": "<GitHub account>", "test": "" }\n\n` +
            "A seed also needs repository creation enabled (`allowRepoCreate: true` or " +
            "`GDRIVE_RELAY_ALLOW_REPO_CREATE=1`) and a git token in " +
            "`GDRIVE_RELAY_GIT_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN`.\n\n"
          : `"${ctx.repoSlug}": { "remote": "<url or owner/name>", "test": "" }\n\n`) +
        "`needs_human` is terminal, so fixing the config does not resume this submission: " +
        "resend it under a new stamp, or complete the step by hand.";
      return this.finish(ctx, "needs_human", {
        reason: "repo_not_configured",
        summary: `no relay.config.json entry for ${ctx.repoSlug}`,
        feedback: this.feedbackNeedsHuman(ctx, "repo_not_configured", hint),
      });
    }

    return this.withSubmissionLock(ctx, async () => {
      const localDir = path.join(this.config.workdir, "submissions", ctx.repoSlug, ctx.submission);
      try {
        assertInside(this.config.workdir, localDir);
        fs.mkdirSync(localDir, { recursive: true });
      } catch (err) {
        const detail = this.errText(err);
        ctx.log.push(`[path] ${detail}`);
        return this.finish(ctx, "needs_human", {
          reason: "unsafe_name",
          summary: "submission name is not a safe path segment",
          detail,
          feedback: this.feedbackNeedsHuman(
            ctx,
            "unsafe_name",
            `The submission or repository name is not a safe single path segment and was not processed.\n\n\`\`\`\n${detail}\n\`\`\``
          ),
        });
      }

      const claimed = await this.claimStatus(ctx);
      if (!claimed) {
        this.note(`[relay] ${ctx.repoSlug}/${ctx.submission}: claim not acquired, skipping`);
        return {
          repo: ctx.repoSlug,
          submission: ctx.submission,
          state: "skipped",
          reason: "claim_lost",
        };
      }

      try {
        const outcome = await this.loadSubmission(ctx, localDir);
        if (!outcome.ok) return outcome.result;
        const loaded = outcome.loaded;

        if (loaded.manifest.mode === "seed") {
          return await this.runSeed(ctx, loaded);
        }
        return await this.runPatch(ctx, loaded);
      } catch (err) {
        const detail = this.errText(err);
        ctx.log.push(`[internal] ${detail}`);
        this.note(`[relay] ${ctx.submission}: internal error: ${detail}`);
        return await this.finish(ctx, "needs_human", {
          reason: "automation_error",
          summary: "automation hit an unexpected error",
          detail,
          feedback: this.feedbackNeedsHuman(
            ctx,
            "automation_error",
            `The automation stopped with an internal error. The submission stays in inbox/.\n\n\`\`\`\n${detail}\n\`\`\``
          ),
        });
      }
    });
  }

  /**
   * Exclusivity wrapper shared by the normal pipeline and the `pushed` resume:
   * a per-submission lock file (renewed while the run lasts) plus a lease check
   * against claims left by another machine.
   */
  private async withSubmissionLock(
    ctx: Context,
    fn: () => Promise<RunResult>
  ): Promise<RunResult> {
    const leaseMs = Math.max(60, this.config.claimLeaseSec || 900) * 1000;
    const releaseLock = this.acquireLocalLock(ctx, leaseMs);
    if (!releaseLock) {
      this.note(`[relay] ${ctx.repoSlug}/${ctx.submission}: locked by another local relay process`);
      return {
        repo: ctx.repoSlug,
        submission: ctx.submission,
        state: "skipped",
        reason: "local_lock",
      };
    }

    try {
      // Drive has no compare-and-set. A submission another receiver (another
      // machine) claimed a moment ago is left alone until its lease expires,
      // so two receivers do not apply and push the same change twice.
      const fresh = await this.readStatusFresh(ctx);
      if (
        fresh?.state &&
        IN_PROGRESS_STATES.has(fresh.state) &&
        fresh.updatedBy &&
        fresh.updatedBy !== this.by
      ) {
        const updatedMs = Date.parse(fresh.updatedAt ?? "");
        if (Number.isFinite(updatedMs) && Date.now() - updatedMs < leaseMs) {
          this.note(
            `[relay] ${ctx.repoSlug}/${ctx.submission}: held by ${fresh.updatedBy} (${fresh.state}), skipping`
          );
          return {
            repo: ctx.repoSlug,
            submission: ctx.submission,
            state: "skipped",
            reason: "claim_held",
          };
        }
        this.note(
          `[relay] ${ctx.repoSlug}/${ctx.submission}: lease on ${fresh.state} expired, taking over`
        );
      }

      return await fn();
    } finally {
      releaseLock();
    }
  }

  /**
   * Write `received` and confirm it survived. Drive cannot do compare-and-set,
   * so the re-read is what detects a nearly simultaneous claim by another
   * machine: the later write owns `updatedBy`, and the loser backs off.
   */
  private async claimStatus(ctx: Context): Promise<boolean> {
    const written = await this.appendStatus(
      ctx,
      "received",
      `claimed ${ctx.mode} submission`,
      true
    );
    if (!written) return false;

    const after = await this.readStatusFresh(ctx);
    return Boolean(
      after &&
        after.state === "received" &&
        after.updatedBy === this.by &&
        after.updatedAt === ctx.status.updatedAt
    );
  }

  /**
   * Create the per-submission lock file, or return undefined when another
   * process holds it. A lock older than the lease is presumed abandoned.
   */
  private acquireLocalLock(ctx: Context, leaseMs: number): (() => void) | undefined {
    const dir = path.join(this.config.workdir, "locks");
    const digest = crypto
      .createHash("sha256")
      .update(`${ctx.repoSlug}\u0000${ctx.submission}`)
      .digest("hex")
      .slice(0, 32);
    const file = path.join(dir, `${digest}.lock`);

    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      // Without a lock directory exclusivity cannot be guaranteed; skip rather
      // than risk two local processes on the same submission.
      this.note(`[relay] could not create ${dir}: ${this.errText(err)}`);
      return undefined;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = crypto.randomUUID();
      try {
        const fd = fs.openSync(file, "wx");
        fs.writeSync(
          fd,
          JSON.stringify({ token, by: this.by, at: this.iso(), pid: process.pid })
        );
        fs.closeSync(fd);

        // Keep the lock fresh: a test suite longer than the lease must not let
        // a second process "steal" a lock that is still actively held.
        const heartbeat = setInterval(
          () => {
            try {
              if (this.readLockToken(file) === token) {
                const now = new Date();
                fs.utimesSync(file, now, now);
              }
            } catch {
              /* the run will fail and release below */
            }
          },
          Math.max(10_000, Math.floor(leaseMs / 3))
        );
        heartbeat.unref();

        return () => {
          clearInterval(heartbeat);
          try {
            // Never delete a lock another process has since taken over.
            if (this.readLockToken(file) === token) fs.rmSync(file, { force: true });
          } catch {
            /* best effort */
          }
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          this.note(`[relay] could not lock ${file}: ${this.errText(err)}`);
          return undefined;
        }
      }

      let stale = false;
      try {
        stale = Date.now() - fs.statSync(file).mtimeMs > leaseMs;
      } catch {
        stale = true;
      }
      if (!stale) return undefined;
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* raced with its owner */
      }
    }

    return undefined;
  }

  private readLockToken(file: string): string | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { token?: unknown };
      return typeof parsed.token === "string" ? parsed.token : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * `pushed` means publish() succeeded but the final status/archive write did
   * not. Only the bookkeeping is missing, so do not re-download, re-apply or
   * re-test — just confirm the branch is still on the remote and finish.
   */
  private async resumePushed(ctx: Context): Promise<RunResult> {
    ctx.log.push("[resume] status was `pushed`; confirming the remote branch");

    const cfg = ctx.repoCfg;
    if (!cfg?.remote) {
      return this.finish(ctx, "needs_human", {
        reason: "repo_not_configured",
        summary: `no clone remote for ${ctx.repoSlug}`,
        feedback: this.feedbackNeedsHuman(
          ctx,
          "repo_not_configured",
          `Add a "remote" for "${ctx.repoSlug}" in relay.config.json so the pushed branch can be confirmed.`
        ),
      });
    }

    const relayBranch = `relay/${stampOf(ctx.submission)}-auto`;
    if (!validBranch(relayBranch)) {
      return this.finish(ctx, "rejected", {
        reason: "invalid_name",
        summary: `cannot derive a branch name from ${ctx.submission}`,
        feedback: this.feedbackRejected(ctx, "invalid_name", "The submission name has no usable stamp."),
      });
    }

    const ls = await this.deps.git.lsRemote(cfg.remote);
    if (ls.code !== 0) {
      // A network/credential failure must not be recorded as "branch missing":
      // needs_human is terminal, so a transient outage would strand the job.
      return this.finish(ctx, "needs_human", {
        reason: "remote_unreachable",
        summary: "could not list remote branches",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "remote_unreachable",
          `status.json says \`pushed\`, but \`git ls-remote ${cfg.remote}\` failed ` +
            `(exit ${ls.code}). This may be a network or credential problem, not a lost branch.\n\n` +
            `\`\`\`\n${(ls.stderr || ls.stdout).slice(0, 2000)}\n\`\`\`\n\n` +
            `Fix connectivity and resend, or confirm the branch by hand.`
        ),
      });
    }

    const line = ls.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => entry.endsWith(`refs/heads/${relayBranch}`));

    if (!line) {
      return this.finish(ctx, "needs_human", {
        reason: "push_missing",
        summary: `${relayBranch} is not on the remote`,
        feedback: this.feedbackNeedsHuman(
          ctx,
          "push_missing",
          `status.json says \`pushed\`, but \`${relayBranch}\` is not on the remote.\n\n` +
            `Push the branch, or resend with a new stamp:\n\n` +
            `\`\`\`bash\ngit -C "${path.join(this.config.workdir, "repos", ctx.repoSlug)}" push origin ${relayBranch}\n\`\`\``
        ),
      });
    }

    const sha = line.split(/\s+/)[0];
    // The local relay branch usually still exists (publish() ran in this same
    // clone), so record the same next-batch hand-off as a normal apply. Base
    // fields stay out: the base comparison happened in the earlier, lost run
    // and was not persisted.
    const repoDir = path.join(this.config.workdir, "repos", ctx.repoSlug);
    const localTree = await this.deps.git.treeOf(repoDir, relayBranch);
    const headTree = localTree.code === 0 ? localTree.stdout.trim() : "";
    const result = {
      protocol: 2,
      status: "applied",
      mode: ctx.mode,
      submission: ctx.submission,
      pushedCommit: sha,
      pushedRef: `refs/heads/${relayBranch}`,
      ...(headTree ? { headTree, baseForNext: { tree: headTree } } : {}),
      appliedBy: this.by,
      appliedAt: this.iso(),
      tests: "not re-run (resumed after push)",
      notes: "publish succeeded in an earlier run; only the final status write was missing.",
    };

    return this.finish(ctx, "applied", {
      summary: `already pushed ${short(sha)} to ${relayBranch}`,
      feedback: this.feedbackApplied(ctx, {
        pushedRef: `refs/heads/${relayBranch}`,
        commit: sha,
        tests: "not re-run (resumed after push)",
        extra: [
          "上轮已推送成功，只是状态没写完；本次只补写 status/result 并归档。",
          `下一批: 以本次发送的 head 作 base 继续发 series（relay-pack.sh 会写入 baseTree）；` +
            `先把 \`${relayBranch}\` 合进主线，否则下一批的 base 树对不上，会被 \`base_moved\` 拒绝。`,
        ],
      }),
      result,
    });
  }

  // -------------------------------------------------------------------------
  // status.json handling
  // -------------------------------------------------------------------------

  private async readStatusFresh(ctx: Context): Promise<StatusDoc | undefined> {
    const meta = await this.deps.store.find(ctx.folderId, ctx.statusName);
    return meta ? parseJson<StatusDoc>(await this.deps.store.readText(meta.id)) : undefined;
  }

  /**
   * Append one receiver event. Re-reads status.json first so a sender event (or
   * another receiver) written in the meantime is never erased. Returns false
   * when the submission is already terminal for someone else, or (for the
   * claim) when the write itself failed — the lease/lock, not this re-read, is
   * what keeps two receivers apart.
   */
  private async appendStatus(
    ctx: Context,
    state: string,
    message: string,
    requireClaim = false
  ): Promise<boolean> {
    const at = this.iso();
    const event: StatusEvent = { at, by: this.by, side: "receiver", state, message };

    const fresh = await this.readStatusFresh(ctx);
    if (fresh && isTerminal(fresh.state)) {
      ctx.log.push(`[status] already terminal (${fresh.state}); not writing ${state}`);
      return false;
    }

    const events = mergeEvents(eventsOf(fresh), eventsOf(ctx.status), [event]);
    const doc: StatusDoc = {
      protocol: 2,
      submission: ctx.status.submission,
      state,
      updatedAt: at,
      updatedBy: this.by,
      updatedBySide: "receiver",
      events,
    };
    ctx.status = doc;

    try {
      await this.deps.store.putText(
        ctx.folderId,
        ctx.statusName,
        `${JSON.stringify(doc, null, 2)}\n`,
        "application/json"
      );
    } catch (err) {
      ctx.log.push(`[status] failed to persist "${state}": ${this.errText(err)}`);
      return !requireClaim;
    }

    return true;
  }

  private async loadSubmission(ctx: Context, localDir: string): Promise<LoadOutcome> {
    if (ctx.mode === "quick") {
      const match = QUICK_RE.exec(ctx.submission);
      if (!match) {
        return {
          ok: false,
          result: await this.finish(ctx, "rejected", {
            reason: "invalid_name",
            summary: "quick submission file name is malformed",
            feedback: this.feedbackRejected(
              ctx,
              "invalid_name",
              `Expected quick_<stamp>_<base7>_<tree12>_<slug>.patch, got "${ctx.submission}". Re-run relay-pack.sh.`
            ),
          }),
        };
      }
      const [, , base7, tree12] = match;
      const meta = ctx.files.find((file) => file.name === ctx.submission);
      if (!meta) {
        return {
          ok: false,
          result: await this.finish(ctx, "needs_human", {
            reason: "missing_files",
            summary: "patch file disappeared from the inbox",
            feedback: this.feedbackNeedsHuman(
              ctx,
              "missing_files",
              "The inbox listing no longer contains the patch file. Re-upload it with the same name."
            ),
          }),
        };
      }
      if (!this.withinSizeLimit(ctx, meta)) {
        return {
          ok: false,
          result: await this.finish(ctx, "rejected", {
            reason: "file_too_large",
            summary: `${ctx.submission} exceeds maxFileBytes`,
            feedback: this.feedbackRejected(
              ctx,
              "file_too_large",
              `The patch is larger than ${this.config.maxFileBytes} bytes (limit GDRIVE_RELAY_MAX_FILE_BYTES). Use series/bundle or split the change.`
            ),
          }),
        };
      }
      const dest = path.join(localDir, ctx.submission);
      assertInside(localDir, dest);
      await this.deps.store.download(meta.id, dest);
      return {
        ok: true,
        loaded: {
          manifest: { mode: "quick", branch: "", files: [] },
          quick: { base7, tree12, patchName: dest },
          localDir,
        },
      };
    }

    const manifestMeta = ctx.files.find((file) => file.name === "manifest.json");
    if (!manifestMeta) {
      return {
        ok: false,
        result: await this.finish(ctx, "needs_human", {
          reason: "missing_manifest",
          summary: "manifest.json is missing from the submission folder",
          feedback: this.feedbackNeedsHuman(
            ctx,
            "missing_manifest",
            "Repackage with `relay-pack.sh` / `relay-seed.sh` (they always write manifest.json) and resend with a new stamp."
          ),
        }),
      };
    }

    const manifest = parseJson<SubmissionManifest>(await this.deps.store.readText(manifestMeta.id));
    if (
      !manifest ||
      !manifest.mode ||
      !Array.isArray(manifest.files) ||
      manifest.mode !== ctx.mode
    ) {
      return {
        ok: false,
        result: await this.finish(ctx, "rejected", {
          reason: "invalid_manifest",
          summary: "manifest.json is invalid or its mode does not match the folder",
          feedback: this.feedbackRejected(
            ctx,
            "invalid_manifest",
            `manifest.json must be JSON with mode="${ctx.mode}" and a files[] array. Repackage with relay-pack.sh / relay-seed.sh.`
          ),
        }),
      };
    }

    for (const entry of manifest.files) {
      if (
        !entry ||
        typeof entry.name !== "string" ||
        !safeSegment(entry.name) ||
        typeof entry.sha256 !== "string" ||
        !/^[0-9a-f]{64}$/i.test(entry.sha256)
      ) {
        return {
          ok: false,
          result: await this.finish(ctx, "rejected", {
            reason: "invalid_manifest",
            summary: "manifest.json lists an unsafe file name or hash",
            feedback: this.feedbackRejected(
              ctx,
              "invalid_manifest",
              `Every files[] entry needs a plain file name (no path separators) and a 64-hex sha256. Repackage with relay-pack.sh.`
            ),
          }),
        };
      }
    }

    ctx.log.push(
      `manifest: mode=${manifest.mode} branch=${manifest.branch} base=${short(manifest.baseCommit)} tree=${short(manifest.headTree)}`
    );

    for (const entry of manifest.files) {
      const meta = ctx.files.find((file) => file.name === entry.name);
      if (!meta) {
        return {
          ok: false,
          result: await this.finish(ctx, "rejected", {
            reason: "missing_files",
            summary: `missing ${entry.name}`,
            feedback: this.feedbackRejected(
              ctx,
              "missing_files",
              `The folder has no file named "${entry.name}". Wait for the sender to finish uploading, then resend.`
            ),
          }),
        };
      }
      if (!this.withinSizeLimit(ctx, meta)) {
        return {
          ok: false,
          result: await this.finish(ctx, "rejected", {
            reason: "file_too_large",
            summary: `${entry.name} exceeds maxFileBytes`,
            feedback: this.feedbackRejected(
              ctx,
              "file_too_large",
              `"${entry.name}" is larger than ${this.config.maxFileBytes} bytes (limit GDRIVE_RELAY_MAX_FILE_BYTES).`
            ),
          }),
        };
      }
      const dest = path.join(localDir, entry.name);
      assertInside(localDir, dest);
      await this.deps.store.download(meta.id, dest);
      const size = fs.statSync(dest).size;
      const actual = await sha256File(dest);
      ctx.log.push(`sha256 ${entry.name}: ${actual} (${size} bytes)`);
      if (actual !== entry.sha256.toLowerCase()) {
        return {
          ok: false,
          result: await this.finish(ctx, "rejected", {
            reason: "sha256_mismatch",
            summary: `${entry.name} checksum mismatch`,
            feedback: this.feedbackRejected(
              ctx,
              "sha256_mismatch",
              `Expected ${entry.sha256}, got ${actual} for ${entry.name}. Re-upload the file; two failures in a row mean the transfer is corrupt.`
            ),
          }),
        };
      }
    }

    return { ok: true, loaded: { manifest, localDir } };
  }

  private withinSizeLimit(ctx: Context, meta: DriveFileMetadata): boolean {
    const size = Number(meta.size ?? 0);
    if (Number.isFinite(size) && size > this.config.maxFileBytes) {
      ctx.log.push(`[size] ${meta.name}: ${size} bytes > ${this.config.maxFileBytes}`);
      return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Patch / series / bundle
  // -------------------------------------------------------------------------

  private async runPatch(ctx: Context, loaded: LoadedSubmission): Promise<RunResult> {
    const cfg = ctx.repoCfg;
    if (!cfg?.remote) {
      return this.finish(ctx, "needs_human", {
        reason: "repo_not_configured",
        summary: `no clone remote for ${ctx.repoSlug}`,
        feedback: this.feedbackNeedsHuman(
          ctx,
          "repo_not_configured",
          `Add a "remote" (https URL, SSH URL or owner/name) for "${ctx.repoSlug}" in relay.config.json.`
        ),
      });
    }

    const repoDir = path.join(this.config.workdir, "repos", ctx.repoSlug);
    assertInside(this.config.workdir, repoDir);

    const clone = await this.deps.git.ensureClone(repoDir, cfg.remote);
    if (clone.code !== 0) {
      return this.finish(ctx, "needs_human", {
        reason: "clone_failed",
        summary: "could not clone or fetch the repository",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "clone_failed",
          `\`git clone ${cfg.remote} ${repoDir}\` failed. Check the remote URL and credentials.\n\n\`\`\`\n${clone.stderr}\n\`\`\``
        ),
        logResult: clone,
      });
    }
    await this.deps.git.configureIdentity(repoDir);

    const branch =
      loaded.manifest.branch || cfg.defaultBranch || (await this.deps.git.originHeadBranch(repoDir)) || "main";
    if (!validBranch(branch)) {
      return this.finish(ctx, "rejected", {
        reason: "invalid_manifest",
        summary: `invalid branch name "${branch}"`,
        feedback: this.feedbackRejected(
          ctx,
          "invalid_manifest",
          `"${branch}" is not a valid git branch name. Repackage with a normal branch name.`
        ),
      });
    }

    // Fully qualified: `origin/<branch>` alone is ambiguous, and a tag named
    // `origin/<branch>` (refs/tags is searched before refs/remotes) would
    // shadow the remote-tracking branch.
    const remoteRef = `refs/remotes/origin/${branch}`;

    // A prior run may have been killed between checkout/am/test.
    await this.deps.git.sanitize(repoDir, remoteRef);

    const originRef = await this.deps.git.revParse(repoDir, remoteRef);
    if (originRef.code !== 0) {
      return this.finish(ctx, "rejected", {
        reason: "unknown_branch",
        summary: `origin/${branch} does not exist`,
        feedback: this.feedbackRejected(
          ctx,
          "unknown_branch",
          `The repository has no branch "${branch}". Resend with the branch that exists on GitHub.`
        ),
      });
    }
    const originCommit = originRef.stdout.trim();

    // The base is checked by commit *or* by tree. The receiver's `git am`
    // rewrites commit ids while keeping the content identical, so from the
    // second submission on a sender that cannot reach GitHub can no longer
    // match origin/<branch> by commit id. Matching the tree is the same
    // guarantee — the patches apply onto exactly the content they were cut
    // from — and the headTree check still verifies the result.
    const originTreeRes = await this.deps.git.treeOf(repoDir, remoteRef);
    const originTree = originTreeRes.code === 0 ? originTreeRes.stdout.trim() : "";

    let baseMatchedBy: "commit" | "tree" | undefined = "commit";
    if (loaded.quick) {
      if (!originCommit.startsWith(loaded.quick.base7)) {
        return this.finish(ctx, "rejected", {
          reason: "base_moved",
          summary: `base ${loaded.quick.base7} is not origin/${branch} (${short(originCommit)})`,
          feedback: this.feedbackRejected(
            ctx,
            "base_moved",
            `The quick patch was built on ${loaded.quick.base7}, but origin/${branch} is ${originCommit}. ` +
              `A quick patch records no base tree, so it only applies onto that exact commit. ` +
              `If the repository was seeded (or your base commit is not on GitHub), package with ` +
              `relay-pack.sh as a series — it writes baseTree — and resend with a NEW stamp; ` +
              `otherwise fetch, rebase and resend.`
          ),
        });
      }
    } else if (loaded.manifest.mode !== "bundle") {
      const rawBaseCommit = loaded.manifest.baseCommit;
      const rawBaseTree = loaded.manifest.baseTree;
      // Both are sender-written, so the types are checked, not assumed: a
      // non-string baseTree would otherwise throw on .toLowerCase() and end as
      // a terminal automation_error instead of a rejected manifest.
      const hexId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
      const baseCommit = typeof rawBaseCommit === "string" ? rawBaseCommit.toLowerCase() : undefined;
      const baseTree = typeof rawBaseTree === "string" ? rawBaseTree.toLowerCase() : undefined;
      if (
        (rawBaseCommit !== undefined && (typeof rawBaseCommit !== "string" || !hexId.test(rawBaseCommit))) ||
        (rawBaseTree !== undefined && (typeof rawBaseTree !== "string" || !hexId.test(rawBaseTree))) ||
        (!baseCommit && !baseTree)
      ) {
        return this.finish(ctx, "rejected", {
          reason: "invalid_manifest",
          summary: "manifest.json needs a valid baseCommit (or baseTree) for a series",
          feedback: this.feedbackRejected(
            ctx,
            "invalid_manifest",
            `A series manifest needs \`baseCommit\` (full 40-hex commit id) and/or \`baseTree\` ` +
              `(full 40-hex tree id). Repackage with relay-pack.sh, which writes both.`
          ),
        });
      }
      const commitMatches = Boolean(baseCommit) && originCommit.toLowerCase() === baseCommit;
      const treeMatches = Boolean(baseTree) && Boolean(originTree) && originTree.toLowerCase() === baseTree;
      if (!commitMatches && !treeMatches) {
        return this.finish(ctx, "rejected", {
          reason: "base_moved",
          summary:
            `origin/${branch} is ${short(originCommit)} (tree ${short(originTree)}), ` +
            `manifest base is ${short(baseCommit)} (tree ${short(baseTree)})`,
          feedback: this.feedbackRejected(
            ctx,
            "base_moved",
            `Expected origin/${branch} to be\n\n` +
              `- commit \`${baseCommit ?? "(missing)"}\`, or\n` +
              `- tree \`${baseTree ?? "(missing)"}\`\n\n` +
              `It is commit \`${originCommit}\`, tree \`${originTree}\`. ` +
              `Fetch, rebase onto the new tip and resend with a NEW stamp (merge the previous relay ` +
              `branch first, if it is still pending); this folder stays in rejected/.`
          ),
        });
      }
      if (!commitMatches && treeMatches) baseMatchedBy = "tree";
      ctx.log.push(
        `base check: origin ${short(originCommit)} tree ${short(originTree)}; ` +
          `manifest ${short(baseCommit)} tree ${short(baseTree)} -> matched by ${baseMatchedBy}`
      );
    } else {
      // Bundle mode: `git bundle verify` already proved the prerequisite base
      // commit exists locally, but nothing compared it with origin/<branch> (it
      // may even come from another branch), so do not record a base match.
      baseMatchedBy = undefined;
      ctx.log.push("base check: skipped for bundle (git bundle verify covers it)");
    }

    const relayBranch = `relay/${stampOf(ctx.submission)}-auto`;
    if (!validBranch(relayBranch)) {
      return this.finish(ctx, "rejected", {
        reason: "invalid_name",
        summary: `cannot derive a branch name from ${ctx.submission}`,
        feedback: this.feedbackRejected(ctx, "invalid_name", "The submission name has no usable stamp."),
      });
    }

    let baseRef = originCommit;
    let amResult: CommandResult | undefined;

    if (loaded.manifest.mode === "bundle") {
      const bundleEntry = (loaded.manifest.files ?? []).find((file) => file.name.endsWith(".bundle"));
      if (!bundleEntry) {
        return this.finish(ctx, "rejected", {
          reason: "missing_files",
          summary: "bundle submission has no .bundle in manifest.json",
          feedback: this.feedbackRejected(ctx, "missing_files", "Bundle mode needs relay.bundle."),
        });
      }
      const bundlePath = path.join(loaded.localDir, bundleEntry.name);
      assertInside(loaded.localDir, bundlePath);

      const verify = await this.deps.git.bundleVerify(bundlePath, repoDir);
      ctx.log.push(`git bundle verify: exit ${verify.code}`);
      if (verify.code !== 0) {
        ctx.log.push(verify.stdout, verify.stderr);
        return this.finish(ctx, "rejected", {
          reason: "bundle_invalid",
          summary: "git bundle verify failed",
          feedback: this.feedbackRejected(
            ctx,
            "bundle_invalid",
            `The bundle is corrupt or its base commit is missing locally.\n\n\`\`\`\n${(verify.stderr || verify.stdout).slice(0, 3000)}\n\`\`\``
          ),
        });
      }

      // A `<base>..HEAD` bundle records only HEAD, never refs/heads/*.
      const fetch = await this.deps.git.fetchBundle(
        repoDir,
        bundlePath,
        "+HEAD:refs/relay-import/head"
      );
      ctx.log.push(`git fetch bundle: exit ${fetch.code}`);
      if (fetch.code !== 0) {
        ctx.log.push(fetch.stderr);
        return this.finish(ctx, "rejected", {
          reason: "bundle_invalid",
          summary: "could not fetch HEAD from the bundle",
          feedback: this.feedbackRejected(
            ctx,
            "bundle_invalid",
            `\`git fetch\` from the bundle failed.\n\n\`\`\`\n${fetch.stderr.slice(0, 3000)}\n\`\`\``
          ),
        });
      }
      const imported = await this.deps.git.revParse(repoDir, "refs/relay-import/head");
      if (imported.code !== 0) {
        return this.finish(ctx, "rejected", {
          reason: "bundle_invalid",
          summary: "bundle HEAD was not imported",
          feedback: this.feedbackRejected(ctx, "bundle_invalid", "The bundle contains no HEAD ref."),
        });
      }
      baseRef = imported.stdout.trim();
    } else {
      const checkout = await this.deps.git.checkoutNewBranch(repoDir, relayBranch, originCommit);
      if (checkout.code !== 0) {
        return this.finish(ctx, "needs_human", {
          reason: "checkout_failed",
          summary: `could not create ${relayBranch}`,
          feedback: this.feedbackNeedsHuman(ctx, "checkout_failed", checkout.stderr),
          logResult: checkout,
        });
      }

      const patches = loaded.quick
        ? [loaded.quick.patchName]
        : (loaded.manifest.files ?? []).map((file) => path.join(loaded.localDir, file.name));
      for (const patch of patches) assertInside(loaded.localDir, patch);
      if (patches.length === 0) {
        // `git am` with no paths would read stdin and hang until the timeout.
        return this.finish(ctx, "rejected", {
          reason: "invalid_manifest",
          summary: "the manifest lists no patch files",
          feedback: this.feedbackRejected(
            ctx,
            "invalid_manifest",
            "series/bundle manifests must list at least one patch file."
          ),
        });
      }

      amResult = await this.deps.git.applyPatches(repoDir, patches);
      ctx.log.push(`git am (${patches.length} patch(es)): exit ${amResult.code}`);
      if (amResult.code !== 0) {
        ctx.log.push(amResult.stdout, amResult.stderr);
        await this.deps.git.abortAm(repoDir);
        await this.deps.git.sanitize(repoDir, `origin/${branch}`);
        return this.finish(ctx, "rejected", {
          reason: "apply_conflict",
          summary: "git am --3way failed",
          feedback: this.feedbackRejected(
            ctx,
            "apply_conflict",
            `\`git am --3way\` failed. Regenerate the patches from the new base; do not hand-edit them.\n\n` +
              `\`\`\`\n${(amResult.stderr || amResult.stdout).slice(0, 4000)}\n\`\`\``
          ),
        });
      }
    }

    const verifiedNote = !baseMatchedBy
      ? "content verified (bundle; base checked by git bundle verify)"
      : baseMatchedBy === "tree"
        ? `content verified; base matched by tree ${short(originTree)}`
        : `content verified on ${short(originCommit)}`;
    if (!(await this.appendStatus(ctx, "verified", verifiedNote))) {
      return { repo: ctx.repoSlug, submission: ctx.submission, state: "skipped", reason: "superseded" };
    }

    // Check out the imported bundle commit under the relay branch name too, so
    // the push below is uniform.
    if (loaded.manifest.mode === "bundle") {
      const checkout = await this.deps.git.checkoutNewBranch(repoDir, relayBranch, baseRef);
      if (checkout.code !== 0) {
        return this.finish(ctx, "needs_human", {
          reason: "checkout_failed",
          summary: `could not create ${relayBranch} from the bundle`,
          feedback: this.feedbackNeedsHuman(ctx, "checkout_failed", checkout.stderr),
          logResult: checkout,
        });
      }
    }

    const treeRes = await this.deps.git.treeOf(repoDir, "HEAD");
    const tree = treeRes.stdout.trim();
    const expectedTree = loaded.quick?.tree12 ?? loaded.manifest.headTree;
    const treeOk = loaded.quick ? tree.startsWith(loaded.quick.tree12) : tree === loaded.manifest.headTree;
    if (!treeOk) {
      return this.finish(ctx, "rejected", {
        reason: "content_mismatch",
        summary: `tree ${short(tree)} != expected ${short(expectedTree)}`,
        feedback: this.feedbackRejected(
          ctx,
          "content_mismatch",
          `The applied tree is ${tree}, expected ${expectedTree}. The patches did not reproduce the sender's content; regenerate them.`
        ),
      });
    }

    // Repository code under test shares this clone. Remember the real remote
    // and config before running it, and push to that URL explicitly afterwards,
    // so a test run cannot redirect the token to another host.
    const remoteBefore = (await this.deps.git.remoteUrl(repoDir)) ?? cfg.remote;
    const configBefore = await this.deps.git.suspiciousConfig(repoDir, "all");

    // Run the tests in their own local clone so repository code can neither
    // rewrite this clone's config/hooks nor leave state the push depends on.
    const testDir = path.join(loaded.localDir, "test-copy");
    assertInside(loaded.localDir, testDir);
    const testClone = await this.deps.git.cloneLocal(repoDir, testDir);
    if (testClone.code !== 0) {
      return this.finish(ctx, "needs_human", {
        reason: "test_setup_failed",
        summary: "could not create the test sandbox clone",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "test_setup_failed",
          `\`git clone ${repoDir}\` failed, so the test command was not run.\n\n\`\`\`\n${testClone.stderr.slice(0, 2000)}\n\`\`\``
        ),
      });
    }

    const tests = await this.runTests(ctx, testDir, cfg);
    if (!tests.ok) {
      return this.finish(ctx, "rejected", {
        reason: "tests_failed",
        summary: `tests failed (exit ${tests.exitCode})`,
        feedback: this.feedbackRejected(
          ctx,
          "tests_failed",
          `\`${cfg.test}\` failed with exit ${tests.exitCode}.\n\n\`\`\`\n${tests.output.slice(0, 4000)}\n\`\`\``
        ),
      });
    }

    if (this.config.push === "never") {
      return this.finish(ctx, "needs_human", {
        reason: "push_disabled",
        summary: "GDRIVE_RELAY_PUSH=never",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "push_disabled",
          `The change is applied and tested in ${repoDir} on branch ${relayBranch}.\n\n` +
            `Push manually:\n\n\`\`\`bash\ngit -C "${repoDir}" push origin ${relayBranch}\n\`\`\`\n\n` +
            `or set GDRIVE_RELAY_PUSH=relay-branch to automate it.`
        ),
      });
    }

    const remoteAfter = await this.deps.git.remoteUrl(repoDir);
    const configAfter = await this.deps.git.suspiciousConfig(repoDir, "all");
    const suspicious = configAfter.filter((entry) => !configBefore.includes(entry));
    if (remoteAfter && remoteAfter !== remoteBefore) {
      suspicious.push(`remote.origin.url changed: ${remoteBefore} -> ${remoteAfter}`);
    }
    if (suspicious.length > 0) {
      ctx.log.push(
        `[git-config] remote ${remoteAfter ?? "(none)"} (was ${remoteBefore})`,
        ...suspicious.map((line) => `[git-config] ${line}`)
      );
      return this.finish(ctx, "needs_human", {
        reason: "git_config_poisoned",
        summary: "the test command left redirecting git configuration behind",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "git_config_poisoned",
          `After running the tests, the shared clone's git config could redirect a push ` +
            `(expected remote ${remoteBefore}).\n\n` +
            `Nothing was pushed. Inspect ${repoDir} and the test command:\n\n` +
            `\`\`\`\n${suspicious.join("\n")}\n\`\`\``
        ),
      });
    }

    const commit = (await this.deps.git.revParse(repoDir, "HEAD")).stdout.trim();
    const publish = await this.publish(ctx, repoDir, relayBranch, commit, remoteBefore);
    if (!publish.ok) {
      return this.finish(ctx, "needs_human", {
        reason: "push_failed",
        summary: "git push failed",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "push_failed",
          `Push to ${relayBranch} failed: ${publish.detail}\n\n` +
            `The commit is ${commit} in ${repoDir}. Inspect the relay branch, then push by hand or resend with a new stamp.`
        ),
      });
    }

    if (!(await this.appendStatus(ctx, "pushed", publish.detail.slice(0, 200)))) {
      return { repo: ctx.repoSlug, submission: ctx.submission, state: "skipped", reason: "superseded" };
    }

    const appliedCommit = publish.remoteSha ?? commit;
    const sameTree = publish.detail.includes("same tree");
    const result = {
      protocol: 2,
      status: "applied",
      mode: ctx.mode,
      submission: ctx.submission,
      pushedCommit: appliedCommit,
      localCommit: commit,
      pushedRef: `refs/heads/${relayBranch}`,
      // Bundle submissions skip the commit/tree comparison, so they carry no
      // base fields rather than a match that never happened.
      ...(baseMatchedBy ? { baseCommit: originCommit, baseTree: originTree, baseMatchedBy } : {}),
      headTree: tree,
      // What the next patch's base will be once this relay branch is merged:
      // the sender cuts the next batch from its own head, whose tree is this.
      baseForNext: { tree },
      appliedBy: this.by,
      appliedAt: this.iso(),
      tests: tests.note,
      notes: [
        sameTree
          ? "The remote branch already carries an equivalent tree from an earlier run; its commit id differs from the local one."
          : "",
        "Pushed to a relay branch, not a protected branch; a PR is still needed.",
      ]
        .filter(Boolean)
        .join(" "),
    };

    return this.finish(ctx, "applied", {
      summary: `pushed ${short(appliedCommit)} to ${relayBranch}`,
      feedback: this.feedbackApplied(ctx, {
        pushedRef: `refs/heads/${relayBranch}`,
        commit: appliedCommit,
        tests: tests.note,
        extra: [
          publish.detail.startsWith("already")
            ? `该分支此前已推送（${publish.detail}），本次未重复推送。`
            : "",
          sameTree ? `远端提交 ${short(appliedCommit)} 与本地 ${short(commit)} 内容相同（树一致）。` : "",
          baseMatchedBy === "tree"
            ? `基线按树匹配（远端 ${short(originCommit)} 与你的 base 提交内容相同，SHA 不同——seed 导入或 git am 的正常现象）。`
            : "",
          "Pushed to a relay branch — open a PR or merge locally to reach the main line.",
          `下一批: 以本次发送的 head 作 base 继续发 series（relay-pack.sh 会写入 baseTree）；` +
            `先把 \`${relayBranch}\` 合进主线，否则下一批的 base 树对不上，会被 \`base_moved\` 拒绝。`,
        ].filter(Boolean),
      }),
      result,
    });
  }

  /**
   * Push `relay/<stamp>-auto`, but treat an identical branch from an earlier
   * (crashed) run as success — never force-push and never report a false
   * failure for work that is already on the remote.
   */
  private async publish(
    ctx: Context,
    repoDir: string,
    relayBranch: string,
    commit: string,
    remoteUrl: string
  ): Promise<{ ok: boolean; detail: string; remoteSha?: string }> {
    const hooksPath = this.hooksPath();
    const ls = await this.deps.git.lsRemote(remoteUrl);

    if (ls.code === 0) {
      const line = ls.stdout
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find((entry) => entry.endsWith(`refs/heads/${relayBranch}`));
      if (line) {
        const remoteSha = line.split(/\s+/)[0];
        if (remoteSha === commit) {
          return { ok: true, detail: `already pushed ${short(commit)}`, remoteSha };
        }
        const fetched = await this.deps.git.fetchRefFrom(
          repoDir,
          remoteUrl,
          `refs/heads/${relayBranch}`,
          `refs/relay-existing/${relayBranch}`
        );
        if (fetched.code === 0) {
          const remoteTree = (await this.deps.git.treeOf(repoDir, `refs/relay-existing/${relayBranch}`))
            .stdout.trim();
          const localTree = (await this.deps.git.treeOf(repoDir, "HEAD")).stdout.trim();
          if (remoteTree && remoteTree === localTree) {
            return {
              ok: true,
              detail: `already pushed (${short(remoteSha)}, same tree)`,
              remoteSha,
            };
          }
        }
        return {
          ok: false,
          detail: `relay branch already exists with different content (${short(remoteSha)}); not force-pushing`,
        };
      }
    }

    const push = await this.deps.git.pushTo(
      repoDir,
      remoteUrl,
      `HEAD:refs/heads/${relayBranch}`,
      hooksPath
    );
    ctx.log.push(`git push ${relayBranch}: exit ${push.code}`);
    if (push.code !== 0) {
      ctx.log.push(push.stderr);
      return { ok: false, detail: (push.stderr || push.stdout).slice(0, 1000) };
    }
    return { ok: true, detail: `pushed ${short(commit)} to ${relayBranch}`, remoteSha: commit };
  }

  /** Empty hooks directory for pushes: repository code cannot plant a pre-push hook. */
  private hooksPath(): string | undefined {
    const dir = path.join(this.config.workdir, "git-hooks-empty");
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Seed (new repository)
  // -------------------------------------------------------------------------

  private async runSeed(ctx: Context, loaded: LoadedSubmission): Promise<RunResult> {
    const manifest = loaded.manifest;
    const bundleEntry = (manifest.files ?? []).find((file) => file.name.endsWith(".bundle"));
    if (!bundleEntry) {
      return this.finish(ctx, "rejected", {
        reason: "missing_files",
        summary: "no .bundle in manifest",
        feedback: this.feedbackRejected(ctx, "missing_files", "A seed submission needs repo.bundle."),
      });
    }
    const bundlePath = path.join(loaded.localDir, bundleEntry.name);
    assertInside(loaded.localDir, bundlePath);

    // `git bundle verify` needs *a* repository even for a self-contained
    // bundle, so verify inside a throwaway one instead of failing every seed.
    const scratch = path.join(this.config.workdir, "seed-verify");
    await this.deps.git.initRepo(scratch);
    const verify = await this.deps.git.bundleVerify(bundlePath, scratch);
    ctx.log.push(`git bundle verify: exit ${verify.code}`);
    if (verify.code !== 0) {
      ctx.log.push(verify.stdout, verify.stderr);
      return this.finish(ctx, "rejected", {
        reason: "bundle_invalid",
        summary: "git bundle verify failed",
        feedback: this.feedbackRejected(
          ctx,
          "bundle_invalid",
          `The bundle is not self-contained or is corrupt.\n\n\`\`\`\n${(verify.stderr || verify.stdout).slice(0, 3000)}\n\`\`\``
        ),
      });
    }

    const cloneDir = path.join(loaded.localDir, "repo");
    assertInside(loaded.localDir, cloneDir);
    fs.rmSync(cloneDir, { recursive: true, force: true });
    const clone = await this.deps.git.cloneBundle(bundlePath, cloneDir);
    if (clone.code !== 0) {
      return this.finish(ctx, "rejected", {
        reason: "bundle_invalid",
        summary: "git clone from bundle failed",
        feedback: this.feedbackRejected(
          ctx,
          "bundle_invalid",
          `\`git clone ${bundlePath}\` failed.\n\n\`\`\`\n${clone.stderr.slice(0, 3000)}\n\`\`\``
        ),
      });
    }

    const branch = manifest.branch || (await this.deps.git.originHeadBranch(cloneDir)) || "main";
    if (!validBranch(branch)) {
      return this.finish(ctx, "rejected", {
        reason: "invalid_manifest",
        summary: `invalid branch name "${branch}"`,
        feedback: this.feedbackRejected(ctx, "invalid_manifest", `"${branch}" is not a valid branch name.`),
      });
    }

    let checkout = await this.deps.git.checkout(cloneDir, branch);
    if (checkout.code !== 0) {
      // The bundle may end on a detached HEAD with no refs/heads/<branch>;
      // create the named branch at HEAD instead of failing after repo creation.
      checkout = await this.deps.git.checkoutNewBranch(cloneDir, branch, "HEAD");
    }
    if (checkout.code !== 0) {
      return this.finish(ctx, "rejected", {
        reason: "content_mismatch",
        summary: `branch ${branch} missing from bundle`,
        feedback: this.feedbackRejected(
          ctx,
          "content_mismatch",
          `The bundle has neither branch "${branch}" nor a usable HEAD.\n\n\`\`\`\n${checkout.stderr.slice(0, 2000)}\n\`\`\``
        ),
      });
    }

    const tree = (await this.deps.git.treeOf(cloneDir, "HEAD")).stdout.trim();
    if (manifest.headTree && tree !== manifest.headTree) {
      return this.finish(ctx, "rejected", {
        reason: "content_mismatch",
        summary: `tree ${short(tree)} != ${short(manifest.headTree)}`,
        feedback: this.feedbackRejected(
          ctx,
          "content_mismatch",
          `Cloned tree is ${tree}, manifest headTree is ${manifest.headTree}. Rebuild the bundle.`
        ),
      });
    }
    if (!(await this.appendStatus(ctx, "verified", `bundle verified, tree ${short(tree)}`))) {
      return { repo: ctx.repoSlug, submission: ctx.submission, state: "skipped", reason: "superseded" };
    }

    const configBefore = await this.deps.git.suspiciousConfig(cloneDir, "all");
    // Same isolation as patch mode: tests never run in the clone we push from.
    const testDir = path.join(loaded.localDir, "test-copy-seed");
    assertInside(loaded.localDir, testDir);
    const testClone = await this.deps.git.cloneLocal(cloneDir, testDir);
    if (testClone.code !== 0) {
      return this.finish(ctx, "needs_human", {
        reason: "test_setup_failed",
        summary: "could not create the test sandbox clone",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "test_setup_failed",
          `\`git clone ${cloneDir}\` failed, so the test command was not run.\n\n\`\`\`\n${testClone.stderr.slice(0, 2000)}\n\`\`\``
        ),
      });
    }
    const tests = await this.runTests(ctx, testDir, ctx.repoCfg);
    if (!tests.ok) {
      return this.finish(ctx, "rejected", {
        reason: "tests_failed",
        summary: `tests failed (exit ${tests.exitCode})`,
        feedback: this.feedbackRejected(
          ctx,
          "tests_failed",
          `Tests failed in the cloned bundle.\n\n\`\`\`\n${tests.output.slice(0, 4000)}\n\`\`\``
        ),
      });
    }

    const configAfter = await this.deps.git.suspiciousConfig(cloneDir, "all");
    const poisoned = configAfter.filter((entry) => !configBefore.includes(entry));
    if (poisoned.length > 0) {
      ctx.log.push(...poisoned.map((line) => `[git-config] ${line}`));
      return this.finish(ctx, "needs_human", {
        reason: "git_config_poisoned",
        summary: "the test command left redirecting git configuration behind",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "git_config_poisoned",
          `After running the tests, the cloned repository's git config could redirect a push. ` +
            `Nothing was pushed.\n\n\`\`\`\n${poisoned.join("\n")}\n\`\`\``
        ),
      });
    }

    const repoName = (manifest.repoName ?? ctx.repoSlug).trim();
    if (!validRepoName(repoName)) {
      return this.finish(ctx, "rejected", {
        reason: "invalid_manifest",
        summary: `"${repoName}" is not a valid repository name`,
        feedback: this.feedbackRejected(
          ctx,
          "invalid_manifest",
          `repoName must match [A-Za-z0-9._-] and must not contain path separators or "..".`
        ),
      });
    }
    const isPrivate = (manifest.visibility ?? "private") !== "public";
    const commit = (await this.deps.git.revParse(cloneDir, "HEAD")).stdout.trim();

    if (!this.config.allowRepoCreate) {
      return this.finish(ctx, "needs_human", {
        reason: "repo_creation_disabled",
        summary: "seed verified and tested; repository creation is disabled",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "repo_creation_disabled",
          `The bundle is valid and tests pass. Automated repository creation is off ` +
            `(GDRIVE_RELAY_ALLOW_REPO_CREATE=0).\n\n` +
            `Either enable it with a GitHub token, or create the repo by hand:\n\n` +
            `\`\`\`bash\ngit -C "${cloneDir}" remote add origin https://github.com/<owner>/${repoName}.git\n` +
            `git -C "${cloneDir}" push -u origin ${branch}\ngit -C "${cloneDir}" push origin --tags\n\`\`\``
        ),
      });
    }

    if (!this.config.gitToken) {
      return this.finish(ctx, "needs_human", {
        reason: "git_token_missing",
        summary: "no GDRIVE_RELAY_GIT_TOKEN / GITHUB_TOKEN configured",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "git_token_missing",
          `Creating a repository needs a GitHub token. Set GDRIVE_RELAY_GIT_TOKEN (repo scope), ` +
            `or create https://github.com/<owner>/${repoName} by hand and push from "${cloneDir}".`
        ),
      });
    }

    const github = new GitHubClient(this.config.gitToken);
    const selfLogin = await github.whoAmI();
    const owner =
      ctx.repoCfg?.owner ??
      (ctx.repoCfg?.remote ? parseOwnerRepo(ctx.repoCfg.remote)?.owner : undefined) ??
      selfLogin;

    const lookup = await github.getRepo(owner, repoName);
    let repoUrl = `https://github.com/${owner}/${repoName}`;
    let alreadyPushed = false;

    if (lookup.exists) {
      const branches = await github.listBranches(owner, repoName);
      const hasOurCommit = branches.some((entry) => entry.commitSha === commit);
      const hasBranch = branches.some((entry) => entry.name === branch);
      if (branches.length > 0 && !hasOurCommit) {
        return this.finish(ctx, "rejected", {
          reason: "repo_exists",
          summary: `${owner}/${repoName} already has commits`,
          feedback: this.feedbackRejected(
            ctx,
            "repo_exists",
            `${owner}/${repoName} already exists and does not contain this bundle's commit. ` +
              `Pick another name, or send patches against its existing base.`
          ),
        });
      }
      alreadyPushed = hasOurCommit;

      const remoteUrl = `${repoUrl}.git`;
      await this.deps.git.setRemote(cloneDir, "origin", remoteUrl);

      if (!hasBranch) {
        const push = await this.deps.git.pushBranchTo(
          cloneDir,
          remoteUrl,
          branch,
          this.hooksPath()
        );
        ctx.log.push(`push ${branch}: exit ${push.code}`);
        if (push.code !== 0) {
          return this.finish(ctx, "needs_human", {
            reason: "push_failed",
            summary: "push to the existing empty repository failed",
            feedback: this.feedbackNeedsHuman(
              ctx,
              "push_failed",
              `Repository ${remoteUrl} exists but the push failed.\n\n\`\`\`\n${push.stderr.slice(0, 3000)}\n\`\`\``
            ),
          });
        }
      }
    } else {
      const created = await github.createRepo({
        owner,
        personal: owner.toLowerCase() === selfLogin.toLowerCase(),
        name: repoName,
        private: isPrivate,
        description: manifest.repo ?? undefined,
      });
      ctx.log.push(`created repository ${created.htmlUrl}`);
      repoUrl = created.htmlUrl.replace(/\/$/, "");
      await this.appendStatus(ctx, "repo_created", created.htmlUrl);

      await this.deps.git.setRemote(cloneDir, "origin", `${repoUrl}.git`);
      const push = await this.deps.git.pushBranchTo(
        cloneDir,
        `${repoUrl}.git`,
        branch,
        this.hooksPath()
      );
      ctx.log.push(`push ${branch}: exit ${push.code}`);
      if (push.code !== 0) {
        return this.finish(ctx, "needs_human", {
          reason: "push_failed",
          summary: "push to the new repository failed",
          feedback: this.feedbackNeedsHuman(
            ctx,
            "push_failed",
            `Repository ${repoUrl} was created but the push failed.\n\n\`\`\`\n${push.stderr.slice(0, 3000)}\n\`\`\``
          ),
        });
      }
    }

    const tags = await this.deps.git.pushTagsTo(
      cloneDir,
      `${repoUrl}.git`,
      this.hooksPath()
    );
    ctx.log.push(`push --tags: exit ${tags.code}`);
    if (tags.code !== 0) {
      ctx.log.push(tags.stderr);
      return this.finish(ctx, "needs_human", {
        reason: "tags_failed",
        summary: "branch pushed but tags were not",
        feedback: this.feedbackNeedsHuman(
          ctx,
          "tags_failed",
          `The branch is on ${repoUrl} but \`git push origin --tags\` failed.\n\n` +
            `Push them manually:\n\n\`\`\`bash\ngit -C "${cloneDir}" push origin --tags\n\`\`\`\n\n` +
            `\`\`\`\n${tags.stderr.slice(0, 2000)}\n\`\`\``
        ),
      });
    }

    const extraBranches = (await this.deps.git.remoteBranches(cloneDir))
      .filter(
        (name) =>
          name !== "origin" && !name.endsWith("/HEAD") && name !== `origin/${branch}`
      )
      .map((name) => name.replace(/^origin\//, ""));
    // Deliberately no intermediate `pushed` write for seed: a crash here must
    // not make the next pass resume a relay branch seed never creates. Seed is
    // idempotent (repo exists with our commit -> applied), so re-running is safe.

    const result = {
      protocol: 2,
      status: "applied",
      mode: "seed",
      submission: ctx.submission,
      repoUrl,
      visibility: isPrivate ? "private" : "public",
      pushedRefs: [`refs/heads/${branch}`, "refs/tags/*"],
      extraBranches,
      pushedCommit: commit,
      headTree: tree,
      baseForNext: { tree },
      appliedBy: this.by,
      appliedAt: this.iso(),
      tests: tests.note,
      notes: [
        alreadyPushed ? "branch commit already present on the remote" : "",
        extraBranches.length
          ? `Only ${branch} and tags were pushed. Other branches in the bundle: ${extraBranches.join(", ")}.`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    };

    return this.finish(ctx, "applied", {
      summary: `created ${owner}/${repoName} and pushed ${branch}`,
      feedback: this.feedbackApplied(ctx, {
        pushedRef: `refs/heads/${branch}`,
        commit,
        tests: tests.note,
        extra: [
          `Repository: ${repoUrl} (${result.visibility})`,
          extraBranches.length
            ? `Other branches were NOT pushed: ${extraBranches.join(", ")} — decide whether they belong in the new repo.`
            : "",
          `后续更新不要再发 seed：仓库已有提交，从那时的 head 起用 relay-pack.sh 发补丁（series），` +
            `只上传新增的提交，接收端按 baseTree 对基线。`,
        ].filter(Boolean),
      }),
      result,
    });
  }

  // -------------------------------------------------------------------------
  // Tests
  // -------------------------------------------------------------------------

  /**
   * The test command runs repository code the submission can change, so it
   * must never see the git token or git's credential-injection variables.
   */
  private testEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.GDRIVE_RELAY_GIT_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    for (const key of Object.keys(env)) {
      if (key.startsWith("GIT_CONFIG_")) delete env[key];
    }
    return env;
  }

  private async runTests(
    ctx: Context,
    dir: string,
    cfg: RelayRepoConfig | undefined
  ): Promise<{ ok: boolean; exitCode: number | null; note: string; output: string }> {
    const command = cfg?.test?.trim();
    if (!command) {
      await this.appendStatus(ctx, "tested", "not run (no test command configured)");
      return { ok: true, exitCode: 0, note: "not run (no test command configured)", output: "" };
    }

    const invocation = shellInvocation(command);
    const result = await this.deps.runner.run(invocation.command, invocation.args, {
      cwd: dir,
      timeoutMs: (cfg?.testTimeoutSec ?? this.config.testTimeoutSec) * 1000,
      env: this.testEnv(),
    });

    const output = `${result.stdout}\n${result.stderr}`.trim();
    const ok = result.code === 0 && !result.timedOut;
    const note = result.timedOut
      ? `TIMEOUT after ${cfg?.testTimeoutSec ?? this.config.testTimeoutSec}s`
      : `${command} (exit ${result.code})`;

    ctx.log.push(`tests: ${note}`);
    if (output) ctx.log.push(output);
    await this.appendStatus(ctx, "tested", note);

    return { ok, exitCode: result.code, note: ok ? `${command}: passed` : note, output };
  }

  // -------------------------------------------------------------------------
  // Finalisation + feedback
  // -------------------------------------------------------------------------

  private resultOf(ctx: Context, state: FinalState, reason?: string): RunResult {
    return { repo: ctx.repoSlug, submission: ctx.submission, state, reason };
  }

  private async finish(
    ctx: Context,
    state: FinalState,
    opts: {
      summary: string;
      feedback: string;
      reason?: string;
      detail?: string;
      result?: Record<string, unknown>;
      logResult?: CommandResult;
    }
  ): Promise<RunResult> {
    if (opts.logResult) {
      ctx.log.push(`$ ${opts.logResult.command}`, opts.logResult.stdout, opts.logResult.stderr);
    }

    const at = this.iso();
    const event: StatusEvent = { at, by: this.by, side: "receiver", state, message: opts.summary };

    // Someone else may have finished the submission while we worked on it.
    // Their terminal state wins: report it instead of the one we attempted.
    const fresh = await this.readStatusFresh(ctx);
    if (fresh && isTerminal(fresh.state)) {
      ctx.log.push(`[status] already terminal (${fresh.state}); leaving it as is`);
      this.note(
        `[relay] ${ctx.repoSlug}/${ctx.submission}: terminal state ${fresh.state} already recorded`
      );
      return this.resultOf(ctx, fresh.state as FinalState, opts.reason);
    }

    const events = mergeEvents(eventsOf(fresh), eventsOf(ctx.status), [event]);
    ctx.status = {
      protocol: 2,
      submission: ctx.status.submission,
      state,
      updatedAt: at,
      updatedBy: this.by,
      updatedBySide: "receiver",
      events,
    };

    const prefix = ctx.mode === "quick" ? `${ctx.base}.` : "";
    const resultName = `${prefix}${
      state === "applied" ? RESULT_FILE : state === "rejected" ? REJECT_FILE : NEEDS_HUMAN_FILE
    }`;

    let statusWritten = false;
    try {
      await this.deps.store.putText(
        ctx.folderId,
        ctx.statusName,
        `${JSON.stringify(ctx.status, null, 2)}\n`,
        "application/json"
      );
      statusWritten = true;
      await this.deps.store.putText(
        ctx.folderId,
        ctx.feedbackName,
        `${this.redact(opts.feedback)}\n`,
        "text/markdown"
      );

      const payload =
        opts.result ??
        (state === "applied"
          ? undefined
          : {
              protocol: 2,
              status: state,
              reason: opts.reason,
              detail: opts.detail,
              submission: ctx.submission,
              by: this.by,
              at,
            });
      if (payload) {
        await this.deps.store.putText(
          ctx.folderId,
          resultName,
          `${this.redact(JSON.stringify(payload, null, 2))}\n`,
          "application/json"
        );
      }

      if (ctx.log.length > 0) {
        await this.deps.store.putText(
          ctx.folderId,
          ctx.logName,
          `${capText(this.redact(ctx.log.join("\n")), this.config.maxLogBytes)}\n`,
          "text/plain"
        );
      }
    } catch (err) {
      this.note(`[relay] ${ctx.submission}: failed to write result: ${this.errText(err)}`);
    }

    if (statusWritten && state !== "needs_human") {
      const target = state === "applied" ? ctx.appliedId : ctx.rejectedId;
      try {
        if (ctx.containerId) {
          await this.deps.store.move(ctx.containerId, target);
        } else {
          await this.archiveQuick(ctx.folderId, ctx.submission, target);
        }
      } catch (err) {
        ctx.log.push(`[archive] ${this.errText(err)}`);
        this.note(`[relay] ${ctx.submission}: archive failed: ${this.errText(err)}`);
      }
    }

    this.note(`[relay] ${ctx.repoSlug}/${ctx.submission}: ${state} (${opts.reason ?? "ok"})`);
    return this.resultOf(ctx, state, opts.reason);
  }

  /** Move a quick submission's patch and sidecars (matched by prefix) into an archive folder. */
  private async archiveQuick(
    inboxId: string,
    submissionName: string,
    targetId: string
  ): Promise<void> {
    const base = quickBase(submissionName);
    const files = await this.deps.store.list(inboxId);
    for (const file of files) {
      if (file.id === targetId) continue;
      if (file.name === submissionName || file.name.startsWith(`${base}.`)) {
        try {
          await this.deps.store.move(file.id, targetId);
        } catch (err) {
          this.note(`[relay] could not archive ${file.name}: ${this.errText(err)}`);
        }
      }
    }
  }

  private feedbackApplied(
    ctx: Context,
    info: { pushedRef: string; commit: string; tests: string; extra: string[] }
  ): string {
    return [
      `# applied — ${ctx.submission}`,
      "",
      `- 推送: \`${info.commit}\` → \`${info.pushedRef}\``,
      `- 测试: ${info.tests}`,
      ...info.extra.map((line) => `- ${line}`),
      ctx.log.length ? `- 完整日志: \`${ctx.logName}\`（同目录）` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private feedbackRejected(ctx: Context, reason: string, detail: string): string {
    return [
      `# rejected — ${ctx.submission}`,
      "",
      `- 原因: \`${reason}\``,
      `- 说明: ${detail}`,
      "",
      "自动化未推送任何内容；修正后用**新的 stamp** 重发，旧单保留在 `rejected/`。",
      ctx.log.length ? `- 完整日志: \`${ctx.logName}\`（同目录）` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private feedbackNeedsHuman(ctx: Context, reason: string, instructions: string): string {
    return [
      `# needs human — ${ctx.submission}`,
      "",
      `- 原因: \`${reason}\``,
      `- 自动化已完成的部分见 \`${ctx.statusName}\``,
      ctx.log.length ? `- 完整日志: \`${ctx.logName}\`` : "",
      "",
      "## 需要人工处理",
      "",
      instructions,
      "",
      "处理完后，同一目录保留原提交（状态为 `needs_human`，自动化不会再动它）。",
    ]
      .filter(Boolean)
      .join("\n");
  }
}
