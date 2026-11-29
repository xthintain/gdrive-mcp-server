import fs from "node:fs";
import path from "node:path";
import type { CollabConfig } from "./config.js";
import type { CollabStore } from "./store.js";
import type {
  CollabChangeEvent,
  CollabIndex,
  CollabPendingOptions,
  CollabPhase,
  CollabProjectView,
  CollabStateFile,
  CollabWaitOptions,
  CollabWatchStatus,
} from "./types.js";

export type CollabNotifier = (events: CollabChangeEvent[]) => void;

/** Contract the MCP layer depends on; tests implement/fake this directly. */
export interface CollabServiceInterface {
  listProjects(): Promise<CollabProjectView[]>;
  markProject(slug: string, watch: boolean): Promise<CollabProjectView>;
  pendingChanges(options?: CollabPendingOptions): CollabChangeEvent[];
  waitForChanges(options?: CollabWaitOptions): Promise<CollabChangeEvent[]>;
  startWatch(): CollabWatchStatus;
  stopWatch(): CollabWatchStatus;
  status(): CollabWatchStatus;
  /**
   * True when `fileId` is a watched project's `state.json`. Lets the MCP layer
   * cheaply recognise its own state writes before parsing them.
   */
  isTrackedStateFile?(fileId: string): boolean;
  /**
   * Remember an `updatedBy` this process just wrote, so the watcher does not
   * wake the agent that made the change when it detects the new version.
   */
  noteSelfWrite?(updatedBy?: string): void;
  setNotifier?(notifier: CollabNotifier | undefined): void;
}

interface PersistedCursor {
  pageToken?: string;
  versions: Record<string, number>;
  /** Last `updatedBy` seen per project, kept for status/debugging. */
  updatedBy?: Record<string, string>;
}

interface ProjectCache {
  slug: string;
  folderId: string;
  stateFileId?: string;
  stateModifiedTime?: string;
  lastVersion?: number;
  phase?: CollabPhase;
  round?: number;
}

interface Waiter {
  since: number;
  resolve: (events: CollabChangeEvent[]) => void;
  timer: NodeJS.Timeout;
}

const INDEX_FILE = "index.json";
const STATE_FILE = "state.json";
const MAX_EVENTS = 200;
const MAX_CHANGE_PAGES = 10;
const MAX_WAIT_SEC = 60;
/**
 * How long a locally written `updatedBy` keeps suppressing notifications. Long
 * enough to cover the next poll, short enough that a genuine later edit by an
 * agent with the same name is not swallowed forever.
 */
const SELF_WRITE_TTL_MS = 15 * 60 * 1000;

function projectView(
  slug: string,
  folderId: string,
  index: CollabIndex,
  cache: ProjectCache | undefined
): CollabProjectView {
  return {
    slug,
    folderId,
    watched: (index.watch ?? []).includes(slug),
    version: cache?.lastVersion,
    phase: cache?.phase,
    round: cache?.round,
  };
}

/**
 * Watches the marked (watched) Drive-collab projects for incremental changes.
 *
 * Detection is deliberately cheap: one Drive `changes.list` call per tick with
 * a persisted page token, filtered to the handful of `state.json` ids the
 * watcher already knows. There is no tree walk and no per-file polling. If the
 * changes feed is unavailable the watcher falls back to one metadata call per
 * watched project.
 */
export class CollabWatcher implements CollabServiceInterface {
  private rootId?: string;
  private projectsFolderId?: string;
  private indexFileId?: string;
  private indexModifiedTime?: string;
  private index?: CollabIndex;

  private readonly projects = new Map<string, ProjectCache>();
  private cursor: PersistedCursor = { versions: {}, updatedBy: {} };
  private cursorLoaded = false;

  private events: CollabChangeEvent[] = [];
  private seq = 0;
  private waiters: Waiter[] = [];
  private lastNotifiedAt = new Map<string, number>();
  private notifier?: CollabNotifier;
  /** `updatedBy` names this process wrote recently → write timestamp. */
  private readonly selfWriteNames = new Map<string, number>();

  private timer?: NodeJS.Timeout;
  private watching = false;
  private ticking = false;
  private startedAt?: string;
  private nextTickAt?: string;
  private lastTickAt?: string;
  private lastError?: string;
  private lastDetection: CollabWatchStatus["lastDetection"] = "none";

  constructor(
    private readonly store: CollabStore,
    private readonly config: CollabConfig,
    private readonly log: (line: string) => void = (line) => console.error(line)
  ) {}

  setNotifier(notifier: CollabNotifier | undefined): void {
    this.notifier = notifier;
  }

  async listProjects(): Promise<CollabProjectView[]> {
    const index = await this.ensureIndex(true);
    return Object.entries(index.projects)
      .map(([slug, folderId]) => projectView(slug, folderId, index, this.projects.get(slug)))
      .sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async markProject(slug: string, watch: boolean): Promise<CollabProjectView> {
    const index = await this.ensureIndex(true);
    const folderId = index.projects[slug];
    if (!folderId) {
      throw new Error(
        `Project "${slug}" is not listed in ${this.config.rootName}/projects/index.json; publish it first.`
      );
    }
    const watched = new Set(index.watch ?? []);
    if (watch) watched.add(slug);
    else watched.delete(slug);
    index.watch = [...watched].sort();
    await this.store.writeJson(this.requireIndexFileId(), index);
    this.index = index;
    this.indexModifiedTime = undefined;
    return projectView(slug, folderId, index, this.projects.get(slug));
  }

  pendingChanges(options: CollabPendingOptions = {}): CollabChangeEvent[] {
    const since = options.sinceSeq ?? 0;
    const limit = Math.max(1, Math.min(options.limit ?? 50, MAX_EVENTS));
    return this.events.filter((event) => event.seq > since).slice(0, limit);
  }

  waitForChanges(options: CollabWaitOptions = {}): Promise<CollabChangeEvent[]> {
    const since = options.sinceSeq ?? 0;
    const timeoutSec = Math.max(0, Math.min(options.timeoutSec ?? 0, MAX_WAIT_SEC));

    const immediate = this.pendingChanges({ sinceSeq: since, limit: options.limit });
    if (immediate.length > 0 || timeoutSec === 0) {
      return Promise.resolve(immediate);
    }

    return new Promise<CollabChangeEvent[]>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter.timer !== timer);
        resolve([]);
      }, timeoutSec * 1000);
      timer.unref();
      this.waiters.push({ since, resolve, timer });
    });
  }

  startWatch(): CollabWatchStatus {
    if (!this.config.enabled) {
      throw new Error("Drive collab watcher is disabled (GDRIVE_COLLAB_ENABLED=0).");
    }
    this.loadCursorOnce();
    if (this.watching) return this.status();
    this.watching = true;
    this.startedAt = new Date().toISOString();
    this.log(`[collab] scanning every ${this.config.intervalSec}s`);
    this.schedule(0);
    return this.status();
  }

  stopWatch(): CollabWatchStatus {
    this.watching = false;
    this.clearTimers();
    this.nextTickAt = undefined;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    this.log("[collab] watch stopped");
    return this.status();
  }

  isTrackedStateFile(fileId: string): boolean {
    // Before the first tick the project caches are empty (a just-published
    // project will not be known yet), so accept the write and let the payload
    // teach us its `updatedBy`; parsing one JSON body is cheap.
    if (this.projects.size === 0) return true;
    for (const cache of this.projects.values()) {
      if (cache.stateFileId === fileId) return true;
    }
    return false;
  }

  noteSelfWrite(updatedBy?: string): void {
    const name = updatedBy?.trim();
    if (!name) return;
    const now = Date.now();
    for (const [key, at] of this.selfWriteNames) {
      if (now - at > SELF_WRITE_TTL_MS) this.selfWriteNames.delete(key);
    }
    this.selfWriteNames.set(name, now);
    this.persistSelfWrites();
  }

  status(): CollabWatchStatus {
    const index = this.index;
    return {
      enabled: this.config.enabled,
      running: this.ticking,
      watching: this.watching,
      intervalSec: this.config.intervalSec,
      startedAt: this.startedAt,
      nextTickAt: this.nextTickAt,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      watchedProjects: (index?.watch ?? []).filter((slug) => index?.projects[slug]),
      pendingEvents: this.events.length,
      lastDetection: this.lastDetection,
    };
  }

  /**
   * One detection pass. Public so tests (and a future CLI) can drive it
   * without timers. Returns only events discovered by this pass.
   */
  async tickOnce(): Promise<CollabChangeEvent[]> {
    if (!this.config.enabled) return [];
    this.loadCursorOnce();
    // Another local process may have published in the last few minutes — the
    // scheduled `collab-check` runs in a fresh process, so in-memory-only
    // bookkeeping would make it treat that push as someone else's.
    this.loadSelfWrites();

    await this.ensureRoot();
    const index = await this.ensureIndex(false);
    const watched = (index.watch ?? []).filter((slug) => Boolean(index.projects[slug]));
    const dirty = new Set<string>();

    for (const slug of watched) {
      const fresh = await this.ensureProjectCache(slug, index.projects[slug]);
      if (fresh) dirty.add(slug);
    }

    if (watched.length > 0) {
      let changes: Array<{ fileId: string; removed: boolean }> = [];
      try {
        changes = await this.detectViaChanges(watched);
        this.lastDetection = "changes-api";
      } catch (err) {
        this.log(
          `[collab] changes feed unavailable, using metadata polling: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        changes = await this.detectViaMetadata(watched);
        this.lastDetection = "metadata-fallback";
      }

      let indexChanged = false;
      for (const change of changes) {
        if (change.fileId === this.indexFileId) {
          indexChanged = true;
          continue;
        }
        const owner = this.ownerOfControlFile(change.fileId);
        if (!owner) continue;
        if (change.removed) {
          const cache = this.projects.get(owner);
          if (cache) cache.stateFileId = undefined;
          dirty.add(owner);
        } else {
          dirty.add(owner);
        }
      }

      if (indexChanged) {
        const refreshed = await this.ensureIndex(true);
        for (const slug of refreshed.watch ?? []) {
          if (refreshed.projects[slug]) dirty.add(slug);
        }
      }
    } else {
      this.lastDetection = "none";
    }

    const events: CollabChangeEvent[] = [];
    for (const slug of dirty) {
      const event = await this.observeProject(slug);
      if (event) events.push(event);
    }

    this.persistCursor();
    this.lastTickAt = new Date().toISOString();
    if (events.length > 0) this.publish(events);
    return events;
  }

  // -- detection ------------------------------------------------------------

  private async detectViaChanges(
    watched: string[]
  ): Promise<Array<{ fileId: string; removed: boolean }>> {
    if (!this.cursor.pageToken) {
      this.cursor.pageToken = await this.store.getStartPageToken();
      for (const slug of watched) {
        await this.baseline(slug);
      }
      this.persistCursor();
      return [];
    }

    const collected: Array<{ fileId: string; removed: boolean }> = [];
    let token = this.cursor.pageToken;
    for (let page = 0; page < MAX_CHANGE_PAGES; page += 1) {
      const result = await this.store.listChanges(token);
      collected.push(...result.changes.map((c) => ({ fileId: c.fileId, removed: c.removed })));
      if (result.newStartPageToken) {
        this.cursor.pageToken = result.newStartPageToken;
        break;
      }
      if (!result.nextPageToken) break;
      token = result.nextPageToken;
      this.cursor.pageToken = token;
    }
    return collected;
  }

  private async detectViaMetadata(
    watched: string[]
  ): Promise<Array<{ fileId: string; removed: boolean }>> {
    const changes: Array<{ fileId: string; removed: boolean }> = [];
    if (this.indexFileId) {
      try {
        const meta = await this.store.getFileMetadata(this.indexFileId);
        if (meta.modifiedTime !== this.indexModifiedTime) {
          this.indexModifiedTime = meta.modifiedTime;
          changes.push({ fileId: this.indexFileId, removed: false });
        }
      } catch {
        /* index missing: ensureIndex will surface it on the next pass */
      }
    }
    for (const slug of watched) {
      const cache = this.projects.get(slug);
      if (!cache?.stateFileId) continue;
      try {
        const meta = await this.store.getFileMetadata(cache.stateFileId);
        if (meta.modifiedTime !== cache.stateModifiedTime) {
          cache.stateModifiedTime = meta.modifiedTime;
          changes.push({ fileId: cache.stateFileId, removed: false });
        }
      } catch {
        cache.stateFileId = undefined;
      }
    }
    return changes;
  }

  private async observeProject(slug: string): Promise<CollabChangeEvent | undefined> {
    const cache = this.projects.get(slug);
    if (!cache) return undefined;
    if (!cache.stateFileId) {
      await this.ensureProjectCache(slug, cache.folderId);
      if (!cache.stateFileId) return undefined;
    }

    let state: CollabStateFile;
    try {
      state = await this.store.readJson<CollabStateFile>(cache.stateFileId);
    } catch (err) {
      this.log(
        `[collab] could not read ${slug}/state.json: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      cache.stateFileId = undefined;
      return undefined;
    }

    const version = typeof state.version === "number" ? state.version : 0;
    const previous = cache.lastVersion ?? 0;
    if (version <= previous) return undefined;

    cache.lastVersion = version;
    cache.phase = state.phase;
    cache.round = typeof state.round === "number" ? state.round : undefined;
    this.cursor.versions[slug] = version;
    const updatedBy = state.updatedBy?.trim();
    if (updatedBy) {
      this.cursor.updatedBy = this.cursor.updatedBy ?? {};
      this.cursor.updatedBy[slug] = updatedBy;
    }

    if (updatedBy && this.isOwnWrite(updatedBy)) {
      this.log(`[collab] ${slug} v${version} is our own write (${updatedBy}); not notifying`);
      return undefined;
    }

    const evalSummary =
      typeof state.lastEval?.summary === "string" ? state.lastEval.summary : undefined;
    const phaseLabel = state.phase
      ? ` [${state.phase}${typeof state.round === "number" ? ` r${state.round}` : ""}]`
      : "";
    const event: CollabChangeEvent = {
      seq: (this.seq += 1),
      at: new Date().toISOString(),
      slug,
      version,
      updatedBy: state.updatedBy,
      updatedAt: state.updatedAt,
      phase: state.phase,
      round: typeof state.round === "number" ? state.round : undefined,
      evalSummary,
      summary:
        `${slug}: v${version}${phaseLabel}` +
        `${state.updatedBy ? ` by ${state.updatedBy}` : ""}` +
        `${evalSummary ? ` — ${evalSummary}` : ""}`,
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
    return event;
  }

  private async baseline(slug: string): Promise<void> {
    const cache = this.projects.get(slug);
    if (!cache?.stateFileId) return;
    try {
      const state = await this.store.readJson<CollabStateFile>(cache.stateFileId);
      const version = typeof state.version === "number" ? state.version : 0;
      cache.lastVersion = version;
      cache.phase = state.phase;
      cache.round = typeof state.round === "number" ? state.round : undefined;
      this.cursor.versions[slug] = version;
      if (state.updatedBy?.trim()) {
        this.cursor.updatedBy = this.cursor.updatedBy ?? {};
        this.cursor.updatedBy[slug] = state.updatedBy.trim();
      }
    } catch {
      /* a project without a readable state.json simply starts at 0 */
    }
  }

  // -- Drive lookups ---------------------------------------------------------

  private async ensureRoot(): Promise<void> {
    if (this.rootId && this.projectsFolderId) return;
    if (!this.rootId) {
      const folder = await this.store.findFolderByName(this.config.rootName);
      if (!folder) {
        throw new Error(
          `Drive folder "${this.config.rootName}" was not found; publish a project with the drive-collab skill first.`
        );
      }
      this.rootId = folder.id;
    }
    if (!this.projectsFolderId) {
      const children = await this.store.listChildren(this.rootId);
      const projects = children.find(
        (child) => child.name === "projects" && child.mimeType === "application/vnd.google-apps.folder"
      );
      if (!projects) {
        throw new Error(
          `"${this.config.rootName}/projects" folder was not found; the collab root is incomplete.`
        );
      }
      this.projectsFolderId = projects.id;
    }
  }

  private async ensureIndex(force: boolean): Promise<CollabIndex> {
    await this.ensureRoot();
    if (!this.indexFileId) {
      const children = await this.store.listChildren(this.projectsFolderId!);
      const index = children.find(
        (child) =>
          child.name === INDEX_FILE && child.mimeType !== "application/vnd.google-apps.folder"
      );
      if (!index) {
        throw new Error(
          `"${this.config.rootName}/projects/${INDEX_FILE}" was not found; publish a project first.`
        );
      }
      this.indexFileId = index.id;
      this.indexModifiedTime = index.modifiedTime;
    }
    if (force || !this.index) {
      const parsed = await this.store.readJson<CollabIndex>(this.indexFileId);
      this.index = {
        protocol: parsed.protocol,
        projects: parsed.projects ?? {},
        watch: Array.isArray(parsed.watch)
          ? parsed.watch.filter((slug): slug is string => typeof slug === "string")
          : [],
      };
    }
    return this.index;
  }

  /**
   * Make sure the watched project's `state.json` id is known. Returns true when
   * a state file was (re)discovered with a version newer than the one we last
   * saw, so the caller treats the project as dirty.
   */
  private async ensureProjectCache(slug: string, folderId: string): Promise<boolean> {
    let cache = this.projects.get(slug);
    if (!cache) {
      cache = { slug, folderId };
      this.projects.set(slug, cache);
    }
    if (cache.stateFileId) return false;

    const children = await this.store.listChildren(folderId);
    const state = children.find(
      (child) => child.name === STATE_FILE && child.mimeType !== "application/vnd.google-apps.folder"
    );
    if (!state) return false;

    cache.stateFileId = state.id;
    cache.stateModifiedTime = state.modifiedTime;

    if (cache.lastVersion === undefined) {
      // A fresh process (the MCP server restarting, or a one-shot
      // `collab-check`) starts with the versions persisted by the previous
      // process. Seeding from the cursor is what lets it report a push that
      // landed while nobody was watching; only a first-ever run baselines.
      const persisted = this.cursor.versions[slug];
      if (typeof persisted === "number") {
        cache.lastVersion = persisted;
        return true;
      }
      await this.baseline(slug);
      return false;
    }
    return true;
  }

  /**
   * True when `updatedBy` means "this machine": listed in config/agent file, or
   * recorded as a recent local write by any local process.
   */
  private isOwnWrite(updatedBy: string): boolean {
    if (this.config.selfAgents.includes(updatedBy)) return true;
    const at = this.selfWriteNames.get(updatedBy);
    if (at === undefined) return false;
    if (Date.now() - at > SELF_WRITE_TTL_MS) {
      this.selfWriteNames.delete(updatedBy);
      return false;
    }
    return true;
  }

  private ownerOfControlFile(fileId: string): string | undefined {
    for (const [slug, cache] of this.projects) {
      if (cache.stateFileId === fileId) return slug;
    }
    return undefined;
  }

  private requireIndexFileId(): string {
    if (!this.indexFileId) {
      throw new Error("Collab index is not loaded yet; call listProjects first.");
    }
    return this.indexFileId;
  }

  // -- notification ---------------------------------------------------------

  private publish(events: CollabChangeEvent[]): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(this.pendingChanges({ sinceSeq: waiter.since }));
    }

    const now = Date.now();
    const notify: CollabChangeEvent[] = [];
    for (const event of events) {
      const last = this.lastNotifiedAt.get(event.slug) ?? 0;
      if (now - last < this.config.notifyCooldownSec * 1000) continue;
      this.lastNotifiedAt.set(event.slug, now);
      notify.push(event);
    }
    if (notify.length === 0 || !this.notifier) return;
    try {
      this.notifier(notify);
    } catch (err) {
      this.log(
        `[collab] notifier failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  // -- timer ----------------------------------------------------------------

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.nextTickAt = new Date(Date.now() + delayMs).toISOString();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runTick();
    }, delayMs);
  }

  private async runTick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tickOnce();
      this.lastError = undefined;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log(`[collab] tick failed: ${this.lastError}`);
    } finally {
      this.ticking = false;
      if (this.watching) {
        this.schedule(this.config.intervalSec * 1000);
      }
    }
  }

  private clearTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  // -- cursor ---------------------------------------------------------------

  private loadCursorOnce(): void {
    if (this.cursorLoaded) return;
    this.cursorLoaded = true;
    try {
      if (fs.existsSync(this.config.cursorPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.config.cursorPath, "utf8")) as PersistedCursor;
        const versions =
          parsed.versions && typeof parsed.versions === "object" ? parsed.versions : {};
        const updatedBy: Record<string, string> = {};
        if (parsed.updatedBy && typeof parsed.updatedBy === "object") {
          for (const [slug, name] of Object.entries(parsed.updatedBy)) {
            if (typeof name === "string") updatedBy[slug] = name;
          }
        }
        this.cursor = { pageToken: typeof parsed.pageToken === "string" ? parsed.pageToken : undefined, versions, updatedBy };
      }
    } catch (err) {
      this.log(
        `[collab] could not read cursor ${this.config.cursorPath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  private persistCursor(): void {
    try {
      fs.mkdirSync(path.dirname(this.config.cursorPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.config.cursorPath, `${JSON.stringify(this.cursor, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      this.log(
        `[collab] could not persist cursor ${this.config.cursorPath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  // -- self writes ----------------------------------------------------------
  //
  // The scheduled `collab-check` is a fresh process every few minutes, so an
  // in-memory record of "we wrote this" would be gone by the time the very
  // check that might wake us runs. The ledger on disk is what keeps the
  // modifying agent from being woken by its own push.

  private loadSelfWrites(): void {
    const now = Date.now();
    try {
      if (fs.existsSync(this.config.selfWritePath)) {
        const parsed = JSON.parse(
          fs.readFileSync(this.config.selfWritePath, "utf8")
        ) as { writes?: Record<string, unknown> };
        const writes = parsed.writes && typeof parsed.writes === "object" ? parsed.writes : {};
        for (const [name, at] of Object.entries(writes)) {
          if (typeof at !== "number" || now - at > SELF_WRITE_TTL_MS) continue;
          const existing = this.selfWriteNames.get(name) ?? 0;
          if (at >= existing) this.selfWriteNames.set(name, at);
        }
      }
    } catch (err) {
      this.log(
        `[collab] could not read self-write ledger ${this.config.selfWritePath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    for (const [name, at] of this.selfWriteNames) {
      if (now - at > SELF_WRITE_TTL_MS) this.selfWriteNames.delete(name);
    }
  }

  private persistSelfWrites(): void {
    try {
      fs.mkdirSync(path.dirname(this.config.selfWritePath), { recursive: true, mode: 0o700 });
      const writes = Object.fromEntries(this.selfWriteNames);
      fs.writeFileSync(
        this.config.selfWritePath,
        `${JSON.stringify({ writes }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 }
      );
    } catch (err) {
      this.log(
        `[collab] could not persist self-write ledger ${this.config.selfWritePath}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
}
