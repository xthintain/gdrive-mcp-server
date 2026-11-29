import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { loadCollabConfig } from "../src/collab/config.js";
import type { CollabConfig } from "../src/collab/config.js";
import type { CollabStore } from "../src/collab/store.js";
import { CollabWatcher } from "../src/collab/watcher.js";
import type { CollabIndex, CollabStateFile } from "../src/collab/types.js";
import { FOLDER_MIME_TYPE } from "../src/drive/service.js";
import type {
  DriveChangesPage,
  DriveFileMetadata,
} from "../src/drive/service.js";

type Stored = CollabIndex | CollabStateFile | Record<string, unknown>;

class FakeStore implements CollabStore {
  public folders = new Map<string, DriveFileMetadata>();
  public childrenByFolder = new Map<string, DriveFileMetadata[]>();
  public json = new Map<string, Stored>();
  public metadataTimes = new Map<string, string>();
  public changesQueue: DriveChangesPage[] = [];
  public changesError?: Error;
  public startToken = "token-start";
  public writes: Array<{ fileId: string; value: unknown }> = [];

  async findFolderByName(name: string): Promise<DriveFileMetadata | undefined> {
    return this.folders.get(name);
  }

  async listChildren(folderId: string): Promise<DriveFileMetadata[]> {
    return this.childrenByFolder.get(folderId) ?? [];
  }

  async getFileMetadata(fileId: string): Promise<DriveFileMetadata> {
    return {
      id: fileId,
      name: fileId,
      mimeType: "application/json",
      modifiedTime: this.metadataTimes.get(fileId),
    };
  }

  async readJson<T>(fileId: string): Promise<T> {
    const value = this.json.get(fileId);
    if (value === undefined) throw new Error(`missing json ${fileId}`);
    return value as T;
  }

  async writeJson(fileId: string, value: unknown): Promise<void> {
    this.writes.push({ fileId, value });
    this.json.set(fileId, value as Stored);
  }

  async getStartPageToken(): Promise<string> {
    return this.startToken;
  }

  async listChanges(): Promise<DriveChangesPage> {
    if (this.changesError) throw this.changesError;
    return this.changesQueue.shift() ?? { changes: [] };
  }
}

const FOLDER = FOLDER_MIME_TYPE;

function makeStore(): FakeStore {
  const store = new FakeStore();
  store.folders.set("agent-collab", {
    id: "root-1",
    name: "agent-collab",
    mimeType: FOLDER,
  });
  store.childrenByFolder.set("root-1", [
    { id: "projects-1", name: "projects", mimeType: FOLDER },
  ]);
  store.childrenByFolder.set("projects-1", [
    { id: "index-1", name: "index.json", mimeType: "application/json", modifiedTime: "t0" },
  ]);
  store.metadataTimes.set("index-1", "t0");
  store.json.set("index-1", {
    protocol: 1,
    projects: { demo: "proj-1" },
    watch: ["demo"],
  } satisfies CollabIndex);
  store.childrenByFolder.set("proj-1", [
    { id: "state-1", name: "state.json", mimeType: "application/json", modifiedTime: "t0" },
    { id: "manifest-1", name: "manifest.json", mimeType: "application/json", modifiedTime: "t0" },
  ]);
  store.json.set("state-1", { protocol: 1, version: 1, updatedBy: "Nova" } satisfies CollabStateFile);
  return store;
}

function makeConfig(dir: string, overrides: Partial<CollabConfig> = {}): CollabConfig {
  return {
    enabled: true,
    autoStart: true,
    rootName: "agent-collab",
    intervalSec: 120,
    notifyCooldownSec: 0,
    selfAgents: [],
    agentFilePath: path.join(dir, "agent.json"),
    selfWritePath: path.join(dir, "self-writes.json"),
    cursorPath: path.join(dir, "cursor.json"),
    ...overrides,
  };
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "collab-test-"));
}

describe("CollabWatcher", () => {
  let store: FakeStore;
  let dir: string;

  beforeEach(() => {
    store = makeStore();
    dir = tempDir();
  });

  it("baselines on the first tick and records the changes cursor", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    const events = await watcher.tickOnce();

    assert.deepEqual(events, []);
    assert.equal(store.writes.length, 0);
    const cursor = JSON.parse(fs.readFileSync(path.join(dir, "cursor.json"), "utf8"));
    assert.equal(cursor.pageToken, "token-start");
    assert.equal(cursor.versions.demo, 1);
    assert.equal(watcher.status().lastDetection, "changes-api");
  });

  it("emits one event per version bump and never twice", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    await watcher.tickOnce();

    store.json.set("state-1", {
      protocol: 1,
      version: 2,
      updatedBy: "Ace",
      updatedAt: "2026-11-29T06:00:00Z",
    } satisfies CollabStateFile);
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });

    const first = await watcher.tickOnce();
    assert.equal(first.length, 1);
    assert.equal(first[0].slug, "demo");
    assert.equal(first[0].version, 2);
    assert.equal(first[0].updatedBy, "Ace");

    store.changesQueue.push({ changes: [{ fileId: "state-1", removed: false }], newStartPageToken: "token-2" });
    const second = await watcher.tickOnce();
    assert.deepEqual(second, []);
    assert.equal(watcher.pendingChanges().length, 1);

    const cursor = JSON.parse(fs.readFileSync(path.join(dir, "cursor.json"), "utf8"));
    assert.equal(cursor.pageToken, "token-2");
  });

  it("reports a version that moved while no watcher was running", async () => {
    const config = makeConfig(dir);
    const first = new CollabWatcher(store, config, () => {});
    await first.tickOnce();

    // The push lands with no watcher alive, and the next process starts fresh.
    store.json.set("state-1", {
      protocol: 1,
      version: 2,
      updatedBy: "Ace",
      updatedAt: "2026-11-29T06:00:00Z",
    } satisfies CollabStateFile);
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });

    const second = new CollabWatcher(store, config, () => {});
    const events = await second.tickOnce();
    assert.equal(events.length, 1);
    assert.equal(events[0].slug, "demo");
    assert.equal(events[0].version, 2);
  });

  it("notifies once per project inside the cooldown but keeps every event", async () => {
    const notified: string[] = [];
    const watcher = new CollabWatcher(
      store,
      makeConfig(dir, { notifyCooldownSec: 600 }),
      () => {}
    );
    watcher.setNotifier((events) => notified.push(...events.map((e) => e.summary)));
    await watcher.tickOnce();

    store.changesQueue.push(
      { changes: [{ fileId: "state-1", removed: false }], newStartPageToken: "t1" },
      { changes: [{ fileId: "state-1", removed: false }], newStartPageToken: "t2" }
    );

    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Ace" });
    await watcher.tickOnce();
    store.json.set("state-1", { protocol: 1, version: 3, updatedBy: "Ace" });
    await watcher.tickOnce();

    assert.equal(watcher.pendingChanges().length, 2);
    assert.equal(notified.length, 1);
  });

  it("does not notify for updates written by a configured self agent", async () => {
    const watcher = new CollabWatcher(
      store,
      makeConfig(dir, { selfAgents: ["Nova"] }),
      () => {}
    );
    await watcher.tickOnce();

    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Nova" });
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });

    const events = await watcher.tickOnce();
    assert.deepEqual(events, []);
    assert.equal(watcher.pendingChanges().length, 0);
  });

  it("does not notify for a state this process just wrote (noteSelfWrite)", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    await watcher.tickOnce();

    watcher.noteSelfWrite("Nova");
    assert.equal(watcher.isTrackedStateFile("state-1"), true);
    assert.equal(watcher.isTrackedStateFile("manifest-1"), false);

    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Nova" });
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });

    const events = await watcher.tickOnce();
    assert.deepEqual(events, []);
    assert.equal(watcher.pendingChanges().length, 0);
    // The version is still consumed: a later genuine edit by Nova is seen.
    store.json.set("state-1", { protocol: 1, version: 3, updatedBy: "Ace" });
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-2",
    });
    const next = await watcher.tickOnce();
    assert.equal(next.length, 1);
    assert.equal(next[0].version, 3);
  });

  it("records the last changer per project in the cursor file", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    await watcher.tickOnce();

    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Ace" });
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });
    await watcher.tickOnce();

    const cursor = JSON.parse(fs.readFileSync(path.join(dir, "cursor.json"), "utf8"));
    assert.equal(cursor.updatedBy.demo, "Ace");
  });

  it("suppresses a self write noted by another local process", async () => {
    const config = makeConfig(dir);
    const server = new CollabWatcher(store, config, () => {});
    await server.tickOnce();
    server.noteSelfWrite("Nova");

    // The scheduled `collab-check` is a fresh process: it must still know the
    // push was ours, or it would wake the agent that made it.
    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Nova" });
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });
    const fresh = new CollabWatcher(store, config, () => {});
    const events = await fresh.tickOnce();

    assert.deepEqual(events, []);
    assert.equal(fresh.pendingChanges().length, 0);
  });

  it("reads this machine's agent names from the agent file", () => {
    const agentFile = path.join(dir, "agent.json");
    fs.writeFileSync(agentFile, JSON.stringify({ agent: "Nova", agents: ["Nova-2"] }));
    const config = loadCollabConfig({
      GDRIVE_COLLAB_AGENT_FILE: agentFile,
      GDRIVE_COLLAB_SELF_AGENTS: "Other,Nova",
      GDRIVE_COLLAB_CURSOR: path.join(dir, "cursor.json"),
    } as NodeJS.ProcessEnv);

    assert.deepEqual(config.selfAgents, ["Other", "Nova", "Nova-2"]);
    assert.equal(config.selfWritePath, path.join(dir, "self-writes.json"));
  });

  it("carries phase, round and the eval summary into the event", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    await watcher.tickOnce();

    store.json.set("state-1", {
      protocol: 1,
      version: 2,
      updatedBy: "Ace",
      phase: "review",
      round: 3,
      lastEval: { round: 3, status: "improved", summary: "p95 210ms → 180ms" },
    } satisfies CollabStateFile);
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });

    const events = await watcher.tickOnce();
    assert.equal(events.length, 1);
    assert.equal(events[0].phase, "review");
    assert.equal(events[0].round, 3);
    assert.equal(events[0].evalSummary, "p95 210ms → 180ms");
    assert.match(events[0].summary, /\[review r3\]/);
    assert.equal((await watcher.listProjects())[0].phase, "review");
  });

  it("falls back to metadata polling when the changes feed fails", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    await watcher.tickOnce();

    store.changesError = new Error("changes.list 500");
    store.metadataTimes.set("state-1", "t1");
    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Ace" });

    const events = await watcher.tickOnce();
    assert.equal(events.length, 1);
    assert.equal(watcher.status().lastDetection, "metadata-fallback");
  });

  it("marks and unmarks projects in projects/index.json", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    const initially = await watcher.listProjects();
    assert.equal(initially[0].watched, true);

    const unwatched = await watcher.markProject("demo", false);
    assert.equal(unwatched.watched, false);
    const written = store.writes.at(-1);
    assert.equal(written?.fileId, "index-1");
    assert.deepEqual((written?.value as CollabIndex).watch, []);

    const watchedAgain = await watcher.markProject("demo", true);
    assert.equal(watchedAgain.watched, true);

    await assert.rejects(() => watcher.markProject("nope", true), /not listed/);
  });

  it("resolves a long-poll wait when the next tick finds a change", async () => {
    const watcher = new CollabWatcher(store, makeConfig(dir), () => {});
    await watcher.tickOnce();

    const waiting = watcher.waitForChanges({ sinceSeq: 0, timeoutSec: 5 });
    store.json.set("state-1", { protocol: 1, version: 2, updatedBy: "Ace" });
    store.changesQueue.push({
      changes: [{ fileId: "state-1", removed: false }],
      newStartPageToken: "token-1",
    });
    await watcher.tickOnce();

    const events = await waiting;
    assert.equal(events.length, 1);
    assert.equal(events[0].version, 2);
  });
});
