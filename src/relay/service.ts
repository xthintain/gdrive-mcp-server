import type { RelayConfig } from "./config.js";
import { describeRelayConfig } from "./config.js";
import type { RelayEngine } from "./engine.js";
import type {
  RelayFeedbackView,
  RelayRunSummary,
  SubmissionRow,
} from "./types.js";

export interface CheckNowOptions {
  /** false → start a run in the background and return immediately. */
  wait?: boolean;
}

export interface CheckNowResult {
  /** true when this call started a run (false: one was already in flight). */
  started: boolean;
  running: boolean;
  summary?: RelayRunSummary;
  lastRun?: RelayRunSummary;
}

export interface WatchOptions {
  /**
   * Plugin wake-up mode (used when the relay lives inside the MCP server):
   * arm the loop but run nothing until the first `wake()` from an actual MCP
   * request, and suspend the timer again after `idleSuspendSec` without
   * activity. The process is then dormant whenever no agent is using it.
   */
  onDemand?: boolean;
}

export interface RelayStatusView {
  enabled: boolean;
  running: boolean;
  watching: boolean;
  /** Armed in plugin wake-up mode (started on demand, not a free-running timer). */
  onDemand: boolean;
  /** True while an on-demand watch is idle: no timer runs, the next request wakes it. */
  suspended: boolean;
  /** Last MCP request that woke the loop (on-demand mode only). */
  lastActivityAt?: string;
  idleSuspendSec: number;
  intervalSec: number;
  startedAt?: string;
  nextRunAt?: string;
  lastRun?: RelayRunSummary;
  lastError?: string;
  config: Record<string, unknown>;
}

/** Contract the MCP layer depends on; tests implement this directly. */
export interface RelayServiceInterface {
  checkNow(options?: CheckNowOptions): Promise<CheckNowResult>;
  listSubmissions(filter?: { repo?: string }): Promise<SubmissionRow[]>;
  readFeedback(repo: string, submission: string): Promise<RelayFeedbackView>;
  startWatch(options?: WatchOptions): RelayStatusView;
  stopWatch(): RelayStatusView;
  status(): RelayStatusView;
  /** Plugin activity signal: arm/resume an on-demand watch. No-op otherwise. */
  wake(): void;
}

/**
 * Owns the timer loop around RelayEngine. Both the `relay --watch` CLI mode and
 * the MCP tools go through the same instance, so a watch started at startup is
 * also visible to (and controllable from) the tools.
 */
export class RelayService implements RelayServiceInterface {
  private inFlight?: Promise<RelayRunSummary>;
  private timer?: NodeJS.Timeout;
  private idleTimer?: NodeJS.Timeout;
  private watching = false;
  private onDemand = false;
  private suspended = false;
  private lastActivityAt?: number;
  private lastRun?: RelayRunSummary;
  private lastError?: string;
  private startedAt?: string;
  private nextRunAt?: string;

  constructor(
    private readonly engine: RelayEngine,
    private readonly config: RelayConfig,
    private readonly log: (line: string) => void = (line) => console.error(line)
  ) {}

  async checkNow(options: CheckNowOptions = {}): Promise<CheckNowResult> {
    const wait = options.wait ?? true;

    if (this.inFlight) {
      if (!wait) return { started: false, running: true, lastRun: this.lastRun };
      const summary = await this.inFlight;
      return { started: false, running: false, summary, lastRun: this.lastRun };
    }

    const promise = this.execute();
    this.inFlight = promise;
    // Handle the rejection on the bookkeeping chain: with `wait: false` nobody
    // else awaits the run, and an unhandled rejection would kill the process.
    void promise
      .catch(() => {
        /* execute() already logged it; waiters see the original rejection */
      })
      .finally(() => {
        if (this.inFlight === promise) this.inFlight = undefined;
      });

    if (!wait) return { started: true, running: true, lastRun: this.lastRun };
    const summary = await promise;
    return { started: true, running: false, summary, lastRun: this.lastRun };
  }

  private async execute(): Promise<RelayRunSummary> {
    this.log(`[relay] check started`);
    try {
      const summary = await this.engine.runOnce();
      this.lastRun = summary;
      this.lastError = undefined;
      this.log(
        `[relay] check finished: ${summary.processed} processed, ${summary.skipped} skipped` +
          (summary.errors.length ? `, ${summary.errors.length} error(s)` : "")
      );
      return summary;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log(`[relay] check failed: ${this.lastError}`);
      throw err;
    }
  }

  listSubmissions(filter: { repo?: string } = {}): Promise<SubmissionRow[]> {
    return this.engine.listSubmissions(filter);
  }

  readFeedback(repo: string, submission: string): Promise<RelayFeedbackView> {
    return this.engine.readFeedback(repo, submission);
  }

  startWatch(options: WatchOptions = {}): RelayStatusView {
    if (!this.config.enabled) {
      throw new Error("Relay is disabled (GDRIVE_RELAY_ENABLED=0 / relay.config.json enabled=false).");
    }
    if (this.watching) {
      // An explicit watch_start from the tools means "poll continuously", even
      // when the plugin armed the loop in on-demand mode at startup.
      if (this.onDemand && options.onDemand !== true) {
        this.onDemand = false;
        this.suspended = false;
        if (this.idleTimer) {
          clearTimeout(this.idleTimer);
          this.idleTimer = undefined;
        }
        // Re-arm rather than reuse the pending timer: that one may be unref'd.
        this.schedule(0);
        this.log(`[relay] watch switched to continuous polling`);
      }
      return this.status();
    }
    this.watching = true;
    this.onDemand = options.onDemand ?? false;
    this.startedAt = new Date().toISOString();
    if (this.onDemand) {
      // Do not touch Drive before an agent actually talks to the plugin.
      this.suspended = true;
      this.lastActivityAt = Date.now();
      this.log(`[relay] armed for plugin wake-up; the first MCP request starts it`);
      return this.status();
    }
    this.log(`[relay] watching every ${this.config.intervalSec}s`);
    this.schedule(0);
    return this.status();
  }

  stopWatch(): RelayStatusView {
    this.watching = false;
    this.onDemand = false;
    this.suspended = false;
    this.clearTimers();
    this.nextRunAt = undefined;
    this.log(`[relay] watch stopped`);
    return this.status();
  }

  /**
   * Called for every MCP request the plugin serves (tools/call, resources/read,
   * prompts/get). In on-demand mode this resumes a suspended loop and restarts
   * the idle countdown; in normal watch mode it is a no-op.
   */
  wake(): void {
    if (!this.watching || !this.onDemand) return;
    this.lastActivityAt = Date.now();
    if (this.suspended) {
      this.suspended = false;
      this.log(`[relay] woken by an MCP request`);
      // The loop was dormant, so look at Drive right away instead of waiting
      // out the remainder of the interval.
      this.schedule(0);
    }
    this.armIdleTimer();
  }

  /**
   * Wait for the current check to finish. Shutting down mid-run would leave the
   * submission claimed on Drive until the lease expires (and could kill `git
   * am`/the test command), so both CLI and MCP shutdown drain first.
   */
  async drain(): Promise<void> {
    if (!this.inFlight) return;
    this.log(`[relay] waiting for the in-flight check to finish`);
    try {
      await this.inFlight;
    } catch {
      /* execute() already logged it */
    }
  }

  status(): RelayStatusView {
    return {
      enabled: this.config.enabled,
      running: Boolean(this.inFlight),
      watching: this.watching,
      onDemand: this.onDemand,
      suspended: this.suspended,
      lastActivityAt:
        this.lastActivityAt === undefined ? undefined : new Date(this.lastActivityAt).toISOString(),
      idleSuspendSec: this.config.idleSuspendSec,
      intervalSec: this.config.intervalSec,
      startedAt: this.startedAt,
      nextRunAt: this.nextRunAt,
      lastRun: this.lastRun,
      lastError: this.lastError,
      config: describeRelayConfig(this.config),
    };
  }

  private schedule(delayMs: number): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.nextRunAt = new Date(Date.now() + delayMs).toISOString();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.nextRunAt = undefined;
      if (!this.watching || this.suspended) return;
      void this.checkNow({ wait: true })
        .catch(() => {
          /* execute() already logged it */
        })
        .finally(() => {
          if (this.watching && !this.suspended) this.schedule(this.config.intervalSec * 1000);
        });
    }, Math.max(0, delayMs));
    // A plugin-attached loop may let the timer go unref'd: the stdio transport
    // keeps the process alive. A free-running watch (`relay --watch`, which has
    // nothing else ref'd) must hold the event loop itself, or Node exits before
    // the first poll.
    if (this.onDemand) this.timer.unref?.();
  }

  private armIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const idleMs = this.config.idleSuspendSec * 1000;
    if (!this.onDemand || idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.watching && this.onDemand) this.suspend();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  /** Stop the poll timer without disarming: the next MCP request resumes it. */
  private suspend(): void {
    this.suspended = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.nextRunAt = undefined;
    this.log(
      `[relay] suspended after ${this.config.idleSuspendSec}s without MCP activity; ` +
        `the next request wakes it`
    );
  }

  private clearTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
}
