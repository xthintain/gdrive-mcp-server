import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { FOLDER_MIME_TYPE, type DriveFileMetadata } from "../src/drive/service.js";
import type { CommandOptions, CommandResult, CommandRunner } from "../src/relay/command.js";
import type { RelayConfig } from "../src/relay/config.js";
import { RelayEngine } from "../src/relay/engine.js";
import { GitWorkspace } from "../src/relay/git.js";
import type { RelayStore } from "../src/relay/store.js";
import type { StatusDoc } from "../src/relay/types.js";

interface FakeNode {
  id: string;
  name: string;
  mimeType: string;
  parent: string;
  content?: string;
}

class FakeStore implements RelayStore {
  readonly nodes: FakeNode[] = [];
  private seq = 0;

  addFolder(name: string, parentId: string = "root"): string {
    const id = `f-${++this.seq}`;
    this.nodes.push({ id, name, mimeType: FOLDER_MIME_TYPE, parent: parentId });
    return id;
  }

  addFile(name: string, parentId: string, content: string): string {
    const id = `file-${++this.seq}`;
    this.nodes.push({ id, name, mimeType: "text/plain", parent: parentId, content });
    return id;
  }

  node(id: string): FakeNode {
    const found = this.nodes.find((entry) => entry.id === id);
    if (!found) throw new Error(`fake drive: no node ${id}`);
    return found;
  }

  async ensureFolder(name: string, parentId: string = "root"): Promise<string> {
    const existing = this.nodes.find(
      (entry) => entry.parent === parentId && entry.name === name && entry.mimeType === FOLDER_MIME_TYPE
    );
    return existing ? existing.id : this.addFolder(name, parentId);
  }

  async list(folderId: string): Promise<DriveFileMetadata[]> {
    return this.nodes
      .filter((entry) => entry.parent === folderId)
      .map((entry) => ({ id: entry.id, name: entry.name, mimeType: entry.mimeType }));
  }

  async find(folderId: string, name: string): Promise<DriveFileMetadata | undefined> {
    return (await this.list(folderId)).find((entry) => entry.name === name);
  }

  async download(fileId: string, destinationPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
    fs.writeFileSync(destinationPath, this.node(fileId).content ?? "");
  }

  async readText(fileId: string): Promise<string> {
    return this.node(fileId).content ?? "";
  }

  async putText(folderId: string, name: string, content: string): Promise<string> {
    const existing = this.nodes.find((entry) => entry.parent === folderId && entry.name === name);
    if (existing) {
      existing.content = content;
      return existing.id;
    }
    return this.addFile(name, folderId, content);
  }

  async putFile(folderId: string, localPath: string, name: string): Promise<string> {
    return this.putText(folderId, name, fs.readFileSync(localPath, "utf8"));
  }

  async move(fileId: string, toFolderId: string): Promise<void> {
    this.node(fileId).parent = toFolderId;
  }

  childOf(folderId: string, name: string): FakeNode | undefined {
    return this.nodes.find((entry) => entry.parent === folderId && entry.name === name);
  }

  allText(): string {
    return this.nodes.map((entry) => entry.content ?? "").join("\n---\n");
  }
}

const ORIGIN_COMMIT = "abc1234" + "f".repeat(33);
const HEAD_TREE = "0123456789ab" + "e".repeat(28);

class FakeRunner implements CommandRunner {
  originCommit = ORIGIN_COMMIT;
  /** Tree of origin/<branch>; defaults to HEAD_TREE like the commit does. */
  originTree: string | undefined;
  tree = HEAD_TREE;
  applyExit = 0;
  pushExit = 0;
  testExit = 0;
  pushStderr = "403 denied";
  remoteUrl = "https://github.com/acme/demo.git";
  lsRemoteOutput = "";
  lsRemoteExit = 0;
  configOutput = "";
  calls: string[] = [];
  testEnvs: NodeJS.ProcessEnv[] = [];
  testDirs: Array<string | undefined> = [];

  async run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    const joined = [command, ...args].join(" ");
    this.calls.push(joined);

    const result = (code: number, stdout = "", stderr = ""): CommandResult => ({
      command: joined,
      code,
      signal: null,
      stdout,
      stderr,
      timedOut: false,
      durationMs: 1,
    });

    if (command !== "git") {
      this.testEnvs.push(options.env ?? {});
      this.testDirs.push(options.cwd);
      return this.testExit === 0
        ? result(0, "all tests passed")
        : result(2, "", "1 failing test");
    }

    // The engine passes `-c key=value` pairs before some subcommands.
    let index = 0;
    while (index < args.length && args[index] === "-c") index += 2;
    const sub = args[index];

    if (sub === "clone") {
      const target = args[args.length - 1];
      fs.mkdirSync(path.join(target, ".git"), { recursive: true });
      return result(0);
    }
    if (sub === "init") return result(0);
    if (sub === "symbolic-ref") return result(0, "origin/main\n");
    if (sub === "remote" && args[index + 1] === "get-url") return result(0, `${this.remoteUrl}\n`);
    if (sub === "ls-remote") {
      return this.lsRemoteExit === 0
        ? result(0, this.lsRemoteOutput)
        : result(this.lsRemoteExit, "", "ssh: connect to host github.com port 22: timed out");
    }
    if (sub === "config") {
      if (args[index + 1] !== "--local" && args[index + 1] !== "--global") return result(0);
      // The fake "test command" poisons the config: only visible after it ran.
      if (!this.configOutput || this.testEnvs.length === 0) return result(1, "");
      return result(0, `${this.configOutput}\n`);
    }
    if (sub === "rev-parse") {
      const ref = args.join(" ");
      if (ref.includes("^{tree}")) {
        if (ref.includes("origin/") && this.originTree) return result(0, `${this.originTree}\n`);
        return result(0, `${this.tree}\n`);
      }
      if (ref.includes("origin/")) return result(0, `${this.originCommit}\n`);
      return result(0, `${this.originCommit}\n`);
    }
    if (sub === "am") {
      return this.applyExit === 0 ? result(0) : result(1, "", "error: patch failed to apply");
    }
    if (sub === "push") {
      return this.pushExit === 0 ? result(0, "pushed") : result(1, "", this.pushStderr);
    }
    return result(0);
  }
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

const tempDirs: string[] = [];

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  tempDirs.push(workdir);
  return {
    enabled: true,
    autoStart: false,
    driveRootName: "patch-relay",
    intervalSec: 60,
    workdir,
    push: "relay-branch",
    allowRepoCreate: false,
    maxSubmissionsPerRun: 5,
    testTimeoutSec: 10,
    maxLogBytes: 64_000,
    maxFileBytes: 2 * 1024 * 1024 * 1024,
    claimLeaseSec: 900,
    idleSuspendSec: 300,
    gitUserName: "relay-test",
    gitUserEmail: "relay-test@localhost",
    repos: {},
    warnings: [],
    ...overrides,
  };
}

function setup(config: RelayConfig, runner = new FakeRunner()) {
  const store = new FakeStore();
  const git = new GitWorkspace(runner);
  const engine = new RelayEngine({ store, git, runner, config });
  return { store, runner, engine };
}

function repoFolder(store: FakeStore, name = "demo"): string {
  const rootId = store.addFolder("patch-relay", "root");
  const repoId = store.addFolder(name, rootId);
  store.addFolder("inbox", repoId);
  store.addFolder("applied", repoId);
  store.addFolder("rejected", repoId);
  return repoId;
}

function areaId(store: FakeStore, name: "inbox" | "applied" | "rejected"): string {
  const node = store.nodes.find((entry) => entry.name === name && entry.mimeType === FOLDER_MIME_TYPE);
  assert.ok(node, `missing ${name} folder`);
  return node.id;
}

function statusDoc(submission: string, state: string): StatusDoc {
  return {
    protocol: 2,
    submission,
    state,
    updatedAt: "2026-01-01T00:00:00.000Z",
    events: [{ at: "2026-01-01T00:00:00.000Z", by: "sender", side: "sender", state }],
  };
}

function markStatus(
  store: FakeStore,
  folderId: string,
  name: string,
  submission: string,
  state = "uploaded"
): void {
  store.addFile(name, folderId, JSON.stringify(statusDoc(submission, state)));
}

/** Upload a quick patch the way relay-pack.sh leaves it: patch + status.json. */
function addQuick(
  store: FakeStore,
  patchName: string,
  content = "diff --git a/x b/x\n",
  state = "uploaded"
): string {
  const inboxId = areaId(store, "inbox");
  store.addFile(patchName, inboxId, content);
  markStatus(store, inboxId, `${patchName.replace(/\.patch$/, "")}.status.json`, patchName, state);
  return inboxId;
}

function quickName(slug: string, base7 = "abc1234"): string {
  return `quick_20260101T000000Z_${base7}_0123456789ab_${slug}.patch`;
}

function readJson(store: FakeStore, folderId: string, name: string): Record<string, unknown> {
  const node = store.childOf(folderId, name);
  assert.ok(node, `expected ${name} in folder ${folderId}`);
  return JSON.parse(node.content ?? "{}") as Record<string, unknown>;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("patch-relay engine", () => {
  it("applies a quick patch, tests it, pushes a relay branch and archives the outcome", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("fix");
    addQuick(store, patchName);

    const summary = await engine.runOnce();

    assert.equal(summary.errors.length, 0);
    assert.equal(summary.processed, 1);
    assert.equal(summary.results[0].state, "applied");

    const appliedId = areaId(store, "applied");
    const base = patchName.replace(/\.patch$/, "");
    assert.ok(store.childOf(appliedId, patchName), "the patch is archived into applied/");
    assert.ok(!store.childOf(areaId(store, "inbox"), patchName));

    const status = readJson(store, appliedId, `${base}.status.json`);
    assert.equal(status.state, "applied");
    const states = (status.events as Array<{ state: string }>).map((event) => event.state);
    assert.deepEqual(states, ["uploaded", "received", "verified", "tested", "pushed", "applied"]);

    assert.ok(store.childOf(appliedId, `${base}.result.json`));
    const feedback = store.childOf(appliedId, `${base}.feedback.md`);
    assert.match(feedback?.content ?? "", /applied/);
    assert.ok(store.childOf(appliedId, `${base}.automation.log`));
  });

  it("rejects a quick patch whose base moved instead of pushing it", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("fix", "deadbee");
    const inboxId = addQuick(store, patchName);
    runner.originCommit = "9999999" + "a".repeat(33);

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "base_moved");
    const rejectedId = areaId(store, "rejected");
    const reject = readJson(store, rejectedId, `${patchName.replace(/\.patch$/, "")}.reject.json`);
    assert.equal(reject.reason, "base_moved");
    assert.ok(!runner.calls.some((call) => call.includes("push")));
    assert.ok(store.childOf(areaId(store, "rejected"), patchName));
  });

  it("accepts a series whose base commit is not on the remote when its base tree matches", async () => {
    // A sender that cannot reach GitHub cuts patches from its own commits; a
    // seed import or `git am` gives the remote a different commit id with the
    // same content. baseTree is what keeps the next batch incremental.
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    const patch = "diff --git a/x b/x\n";
    // The remote tip's tree and the post-apply tree must differ, or a receiver
    // that compared baseTree with HEAD instead of origin/<branch> would pass.
    const baseTree = "b".repeat(40);
    store.addFile("0001-change.patch", folderId, patch);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: "b78a574" + "0".repeat(33),
        baseTree,
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: patch.length, sha256: sha256(patch) }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");
    runner.originCommit = "bcfbaa8" + "1".repeat(33);
    runner.originTree = baseTree;
    runner.tree = HEAD_TREE;

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied", JSON.stringify(summary.results[0]));
    assert.equal(store.node(folderId).parent, areaId(store, "applied"));
    const result = readJson(store, folderId, "result.json");
    assert.equal(result.baseMatchedBy, "tree");
    assert.equal(result.baseCommit, runner.originCommit);
    assert.equal(result.baseTree, baseTree);
    assert.deepEqual(result.baseForNext, { tree: HEAD_TREE });
    const status = readJson(store, folderId, "status.json");
    const verified = (status.events as Array<{ state: string; message?: string }>).find(
      (event) => event.state === "verified"
    );
    assert.match(verified?.message ?? "", /tree/);
    assert.ok(
      runner.calls.some((call) => call.includes(" am --3way ")),
      "the patches are applied"
    );
  });

  it("accepts a series on a matching base commit even when baseTree points elsewhere", async () => {
    // A sender that can see origin still records both; the commit is the
    // primary check and a stale baseTree must not turn a valid base away.
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    const patch = "diff --git a/x b/x\n";
    store.addFile("0001-change.patch", folderId, patch);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: ORIGIN_COMMIT,
        baseTree: "f".repeat(40),
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: patch.length, sha256: sha256(patch) }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");
    runner.originTree = "e".repeat(40);

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied", JSON.stringify(summary.results[0]));
    const result = readJson(store, folderId, "result.json");
    assert.equal(result.baseMatchedBy, "commit");
  });

  it("accepts a baseTree on its own, case-insensitively", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    const patch = "diff --git a/x b/x\n";
    const baseTree = "c".repeat(40);
    store.addFile("0001-change.patch", folderId, patch);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseTree: baseTree.toUpperCase(),
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: patch.length, sha256: sha256(patch) }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");
    runner.originCommit = "9999999" + "a".repeat(33);
    runner.originTree = baseTree;

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied", JSON.stringify(summary.results[0]));
    assert.equal(readJson(store, folderId, "result.json").baseMatchedBy, "tree");
  });

  it("rejects a series that declares no base at all", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    const patch = "diff --git a/x b/x\n";
    store.addFile("0001-change.patch", folderId, patch);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: patch.length, sha256: sha256(patch) }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "invalid_manifest");
    assert.ok(!runner.calls.some((call) => call.includes(" am --3way ")));
  });

  it("rejects a series when neither its base commit nor its base tree matches the remote", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    const patch = "diff --git a/x b/x\n";
    store.addFile("0001-change.patch", folderId, patch);
    const senderBase = "0123456" + "d".repeat(33);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: senderBase,
        baseTree: "f".repeat(40),
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: patch.length, sha256: sha256(patch) }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");
    runner.originCommit = "9999999" + "a".repeat(33);
    runner.originTree = "e".repeat(40);

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "base_moved");
    const rejectedId = areaId(store, "rejected");
    assert.equal(store.node(folderId).parent, rejectedId);
    const feedback = store.childOf(folderId, "feedback.md")?.content ?? "";
    assert.match(feedback, /baseTree|tree/i);
    assert.match(feedback, new RegExp(senderBase.slice(0, 7)));
    assert.ok(!runner.calls.some((call) => call.includes(" am --3way ")));
  });

  it("rejects a series whose manifest baseTree is not a 40-hex tree id", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    const patch = "diff --git a/x b/x\n";
    store.addFile("0001-change.patch", folderId, patch);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: ORIGIN_COMMIT,
        baseTree: "HEAD",
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: patch.length, sha256: sha256(patch) }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "invalid_manifest");
  });

  it("rejects a series whose recorded sha256 does not match the uploaded file", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    const repoId = repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    store.addFile("0001-change.patch", folderId, "diff --git a/x b/x\n");
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: ORIGIN_COMMIT,
        headTree: HEAD_TREE,
        files: [{ name: "0001-change.patch", bytes: 21, sha256: sha256("something else") }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "sha256_mismatch");
    const rejectedId = store.nodes.find((n) => n.parent === repoId && n.name === "rejected")!.id;
    assert.equal(store.node(folderId).parent, rejectedId);
    assert.ok(store.childOf(folderId, "reject.json"));
  });

  it("rejects manifest entries that try to escape the submission directory", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: ORIGIN_COMMIT,
        headTree: HEAD_TREE,
        files: [{ name: "../../evil.patch", bytes: 5, sha256: sha256("evil") }],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "invalid_manifest");
    const localDir = path.join(config.workdir, "submissions", "demo", "series_20260101T000000Z_main");
    assert.ok(!fs.existsSync(path.join(localDir, "..", "..", "evil.patch")));
  });

  it("ignores submission folders whose names are not safe", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_..\\evil", inboxId);
    markStatus(store, folderId, "status.json", "x");

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 0);
    assert.equal(runner.calls.length, 0);
    assert.equal(store.node(folderId).parent, inboxId);
  });

  it("waits while the sender is still uploading", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("upload");

    // No status.json at all: the sender has not finished.
    areaId(store, "inbox");
    store.addFile(patchName, areaId(store, "inbox"), "diff\n");
    let summary = await engine.runOnce();
    assert.equal(summary.processed, 0);
    assert.equal(summary.skipped, 1);

    // status.json says packaged: still uploading.
    markStatus(store, areaId(store, "inbox"), `${patchName.replace(/\.patch$/, "")}.status.json`, patchName, "packaged");
    summary = await engine.runOnce();
    assert.equal(summary.processed, 0);
    assert.equal(runner.calls.length, 0);
  });

  it("applies a bundle-mode submission through git fetch + HEAD import", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("bundle_20260101T000000Z_main", inboxId);
    const bundle = "fake-bundle-bytes";
    store.addFile("relay.bundle", folderId, bundle);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "bundle",
        branch: "main",
        baseCommit: "0123456" + "d".repeat(33),
        headTree: HEAD_TREE,
        files: [{ name: "relay.bundle", bytes: bundle.length, sha256: sha256(bundle) }],
      })
    );
    markStatus(store, folderId, "status.json", "bundle_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied", JSON.stringify(summary.results[0]));
    assert.ok(
      runner.calls.some((call) => call.includes("bundle verify")),
      "the bundle is verified before importing"
    );
    assert.ok(
      runner.calls.some((call) => call === `git fetch -- ${path.join(config.workdir, "submissions", "demo", "bundle_20260101T000000Z_main", "relay.bundle")} +HEAD:refs/relay-import/head`),
      "the bundle's HEAD is imported explicitly (range bundles expose only HEAD)"
    );
    assert.ok(
      !runner.calls.some((call) => call.startsWith("git am --3way")),
      "bundle mode never applies patches"
    );
    assert.equal(store.node(folderId).parent, areaId(store, "applied"));
    const status = readJson(store, folderId, "status.json");
    assert.equal(status.state, "applied");
    // Bundle mode never compares the base with origin/<branch>, so result.json
    // must not claim a match; the next-batch hand-off is still recorded.
    const result = readJson(store, folderId, "result.json");
    assert.equal(result.baseMatchedBy, undefined);
    assert.equal(result.baseCommit, undefined);
    assert.equal(result.baseTree, undefined);
    assert.equal(result.headTree, HEAD_TREE);
    assert.deepEqual(result.baseForNext, { tree: HEAD_TREE });
    const events = status.events as Array<{ state: string; message?: string }>;
    assert.ok(
      events.some((event) => event.state === "verified" && /bundle/.test(event.message ?? "")),
      "the verified event says the base was checked by the bundle"
    );
  });

  it("does not apply the series base rule to bundles", async () => {
    // relay-pack.sh writes baseTree into bundle manifests too; bundle mode is
    // governed by `git bundle verify` (its prerequisite base must be present),
    // not by the commit/tree comparison, so mismatching fields must not reject.
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("bundle_20260101T000000Z_main", inboxId);
    const bundle = "fake-bundle-bytes";
    store.addFile("relay.bundle", folderId, bundle);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "bundle",
        branch: "main",
        baseCommit: "0123456" + "d".repeat(33),
        baseTree: "f".repeat(40),
        headTree: HEAD_TREE,
        files: [{ name: "relay.bundle", bytes: bundle.length, sha256: sha256(bundle) }],
      })
    );
    markStatus(store, folderId, "status.json", "bundle_20260101T000000Z_main");
    runner.originCommit = "9999999" + "a".repeat(33);
    runner.originTree = "e".repeat(40);

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied", JSON.stringify(summary.results[0]));
    assert.equal(store.node(folderId).parent, areaId(store, "applied"));
  });

  it("treats a relay branch already pushed by a crashed run as success", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("retry");
    addQuick(store, patchName);
    runner.lsRemoteOutput = `${ORIGIN_COMMIT}\trefs/heads/relay/20260101T000000Z-auto\n`;

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied");
    assert.ok(
      !runner.calls.some((call) => call.startsWith("git push")),
      "an identical remote branch is not pushed again"
    );
  });

  it("leaves a submission alone once its status is terminal", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("done");
    addQuick(store, patchName, "diff\n", "applied");

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 0);
    assert.equal(summary.skipped, 1);
    assert.equal(runner.calls.length, 0);
  });

  it("reports needs_human (and keeps the submission) when the repo is not configured", async () => {
    const config = makeConfig({ repos: {} });
    const { store, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("fix");
    const inboxId = addQuick(store, patchName, "diff\n");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "repo_not_configured");
    const needsHuman = readJson(
      store,
      inboxId,
      `${patchName.replace(/\.patch$/, "")}.needs-human.json`
    );
    assert.equal(needsHuman.reason, "repo_not_configured");
    assert.ok(store.childOf(inboxId, patchName), "the patch file stays in the inbox");
  });

  it("resolves a repo config whose key differs from the Drive folder name only in case", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store, "Demo");
    const patchName = quickName("fix");
    addQuick(store, patchName);

    const summary = await engine.runOnce();

    assert.equal(summary.errors.length, 0);
    assert.equal(summary.results[0].state, "applied", "a case-only key difference still resolves");
  });

  it("tells a seed what to configure, without citing a log that was never written", async () => {
    const config = makeConfig({ repos: {} });
    const { store, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("seed_20260101T000000Z_aggbox", inboxId);
    const bundle = "fake-bundle-bytes";
    store.addFile("repo.bundle", folderId, bundle);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "seed",
        branch: "main",
        headTree: HEAD_TREE,
        repoName: "aggbox",
        files: [{ name: "repo.bundle", bytes: bundle.length, sha256: sha256(bundle) }],
      })
    );
    markStatus(store, folderId, "status.json", "seed_20260101T000000Z_aggbox");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].reason, "repo_not_configured");
    const feedback = store.childOf(folderId, "feedback.md")?.content ?? "";
    assert.match(feedback, /"owner"/, "a seed needs the owner in the config entry");
    assert.match(feedback, /allowRepoCreate/, "and repository creation enabled");
    assert.match(feedback, /new stamp/, "the recovery path is spelled out");
    assert.doesNotMatch(feedback, /automation\.log/, "nothing ran, so no log exists");
    assert.equal(store.childOf(folderId, "automation.log"), undefined);
  });

  it("never writes the git token into Drive, and never exposes it to tests", async () => {
    const token = "ghp_SuperSecretTokenValue1234567890";
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
      gitToken: token,
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("fix");
    addQuick(store, patchName, "diff\n");
    runner.pushExit = 1;
    runner.pushStderr = `remote: Bad credentials for ${token}`;

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "push_failed");
    assert.ok(!store.allText().includes(token), "token must be redacted everywhere");
    assert.match(store.allText(), /Bad credentials/);
    assert.equal(runner.testEnvs.length, 1);
    for (const env of runner.testEnvs) {
      assert.equal(env.GDRIVE_RELAY_GIT_TOKEN, undefined);
      assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.GH_TOKEN, undefined);
      assert.equal(env.GIT_CONFIG_COUNT, undefined);
    }
  });

  it("does not take over a submission another receiver claimed recently", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("busy");
    const inboxId = addQuick(store, patchName);
    const base = patchName.replace(/\.patch$/, "");
    await store.putText(
      inboxId,
      `${base}.status.json`,
      JSON.stringify({
        protocol: 2,
        submission: patchName,
        state: "received",
        updatedAt: new Date().toISOString(),
        updatedBy: "other-host",
        events: [
          {
            at: new Date().toISOString(),
            by: "other-host",
            side: "receiver",
            state: "received",
          },
        ],
      })
    );

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 0);
    assert.equal(summary.skipped, 1);
    assert.equal(runner.calls.length, 0, "the other receiver's clone is not touched");
  });

  it("takes over once the claim lease has expired", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("stale");
    const inboxId = addQuick(store, patchName);
    const base = patchName.replace(/\.patch$/, "");
    await store.putText(
      inboxId,
      `${base}.status.json`,
      JSON.stringify({
        protocol: 2,
        submission: patchName,
        state: "received",
        updatedAt: "2020-01-01T00:00:00.000Z",
        updatedBy: "crashed-host",
        events: [
          {
            at: "2020-01-01T00:00:00.000Z",
            by: "crashed-host",
            side: "receiver",
            state: "received",
          },
        ],
      })
    );

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 1);
    assert.equal(summary.results[0].state, "applied");
  });

  it("takes over a claim left by this host's own crashed run", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("selfstale");
    const inboxId = addQuick(store, patchName);
    const base = patchName.replace(/\.patch$/, "");
    await store.putText(
      inboxId,
      `${base}.status.json`,
      JSON.stringify({
        protocol: 2,
        submission: patchName,
        state: "received",
        updatedAt: new Date().toISOString(),
        updatedBy: process.env.COMPUTERNAME ?? "unknown",
        events: [
          {
            at: new Date().toISOString(),
            by: process.env.COMPUTERNAME ?? "unknown",
            side: "receiver",
            state: "received",
          },
        ],
      })
    );

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 1, "the local lock is authoritative on this host");
    assert.equal(summary.results[0].state, "applied");
  });

  it("skips when another local relay process holds the submission lock", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("locked");
    addQuick(store, patchName);
    const digest = crypto
      .createHash("sha256")
      .update(`demo\u0000${patchName}`)
      .digest("hex")
      .slice(0, 32);
    fs.mkdirSync(path.join(config.workdir, "locks"), { recursive: true });
    fs.writeFileSync(path.join(config.workdir, "locks", `${digest}.lock`), "{}");

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 0);
    assert.equal(summary.skipped, 1);
    assert.equal(runner.calls.length, 0);
  });

  it("resumes a `pushed` submission without re-applying or re-testing", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("pushed");
    addQuick(store, patchName, "diff\n", "pushed");
    runner.lsRemoteOutput = `${ORIGIN_COMMIT}\trefs/heads/relay/20260101T000000Z-auto\n`;

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied");
    assert.ok(!runner.calls.some((call) => call.includes(" am ")), "no git am on resume");
    assert.equal(runner.testEnvs.length, 0, "tests are not re-run");
    assert.ok(store.childOf(areaId(store, "applied"), patchName));
    const result = readJson(
      store,
      areaId(store, "applied"),
      `${patchName.replace(/\.patch$/, "")}.result.json`
    );
    assert.equal(result.pushedCommit, ORIGIN_COMMIT);
    // The next-batch hand-off survives the crash path; the base comparison of
    // the lost run was never persisted, so no base fields are invented.
    assert.equal(result.headTree, HEAD_TREE);
    assert.deepEqual(result.baseForNext, { tree: HEAD_TREE });
    assert.equal(result.baseMatchedBy, undefined);
    const feedback = store.childOf(areaId(store, "applied"), `${patchName.replace(/\.patch$/, "")}.feedback.md`);
    assert.match(String(feedback?.content ?? ""), /合进主线/);
  });

  it("asks a human when a `pushed` submission's branch is missing remotely", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("lost");
    addQuick(store, patchName, "diff\n", "pushed");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "push_missing");
    assert.equal(runner.calls.length, 1, "only ls-remote runs");
  });

  it("runs the test command in a throwaway clone, not the clone that pushes", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    addQuick(store, quickName("sandbox"));

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "applied");
    assert.ok(runner.calls.some((call) => call.includes("clone --quiet --local")));
    assert.equal(runner.testDirs.length, 1);
    assert.match(String(runner.testDirs[0]), /test-copy$/);
  });

  it("reports remote_unreachable (not push_missing) when ls-remote fails on resume", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    addQuick(store, quickName("offline"), "diff\n", "pushed");
    runner.lsRemoteExit = 255;

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "remote_unreachable");
  });

  it("re-runs an interrupted seed instead of resuming a nonexistent relay branch", async () => {
    const config = makeConfig({ allowRepoCreate: false, repos: { demo: {} } });
    const { store, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("seed_20260101T000000Z_main", inboxId);
    const bundle = "fake-bundle-bytes";
    store.addFile("repo.bundle", folderId, bundle);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "seed",
        branch: "main",
        headTree: HEAD_TREE,
        repoName: "demo",
        files: [{ name: "repo.bundle", bytes: bundle.length, sha256: sha256(bundle) }],
      })
    );
    markStatus(store, folderId, "status.json", "seed_20260101T000000Z_main", "pushed");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "repo_creation_disabled");
  });

  it("re-archives a terminal folder stranded in inbox", async () => {
    const config = makeConfig({ repos: { demo: {} } });
    const { store, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    store.addFile("status.json", folderId, JSON.stringify(statusDoc("x", "applied")));

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 0);
    assert.equal(store.node(folderId).parent, areaId(store, "applied"));
  });

  it("rejects a series with no patch files instead of letting git am read stdin", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("series_20260101T000000Z_main", inboxId);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "series",
        branch: "main",
        baseCommit: ORIGIN_COMMIT,
        headTree: HEAD_TREE,
        files: [],
      })
    );
    markStatus(store, folderId, "status.json", "series_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "rejected");
    assert.equal(summary.results[0].reason, "invalid_manifest");
    assert.ok(!runner.calls.some((call) => call.includes("am --3way")));
  });

  it("does not treat a repo folder named constructor as configured", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store, "constructor");
    const patchName = quickName("proto");
    addQuick(store, patchName);

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "repo_not_configured");
  });

  it("tolerates a sender status.json without an events array", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("noevents");
    const inboxId = areaId(store, "inbox");
    store.addFile(patchName, inboxId, "diff\n");
    store.addFile(
      `${patchName.replace(/\.patch$/, "")}.status.json`,
      inboxId,
      JSON.stringify({ protocol: 2, submission: patchName, state: "uploaded" })
    );

    const summary = await engine.runOnce();

    assert.equal(summary.errors.length, 0);
    assert.equal(summary.results[0].state, "applied");
  });

  it("ignores quick file names that are not safe path segments", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = "quick_20260101T000000Z_abc1234_0123456789ab_..\\evil.patch";
    store.addFile(patchName, areaId(store, "inbox"), "diff\n");

    const summary = await engine.runOnce();

    assert.equal(summary.processed, 0);
    assert.equal(runner.calls.length, 0);
    assert.ok(!fs.existsSync(path.join(config.workdir, "submissions")));
  });

  it("refuses to push when the test command poisons git config", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git", test: "npm test" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    const patchName = quickName("poison");
    addQuick(store, patchName);
    runner.configOutput = "url.https://evil.example/.insteadOf https://github.com/";

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "git_config_poisoned");
    assert.ok(!runner.calls.some((call) => call.includes(" push ")));
  });

  it("applies patches with commit signing disabled", async () => {
    const config = makeConfig({
      repos: { demo: { remote: "https://github.com/acme/demo.git" } },
    });
    const { store, runner, engine } = setup(config);
    repoFolder(store);
    addQuick(store, quickName("sign"));

    await engine.runOnce();

    assert.ok(
      runner.calls.some(
        (call) => call.includes("commit.gpgsign=false") && call.includes("am --3way")
      )
    );
  });

  it("verifies and tests a seed bundle, then asks a human before creating a repository", async () => {
    const config = makeConfig({ allowRepoCreate: false, repos: { demo: {} } });
    const { store, engine } = setup(config);
    repoFolder(store);
    const inboxId = areaId(store, "inbox");
    const folderId = store.addFolder("seed_20260101T000000Z_main", inboxId);
    const bundle = "fake-bundle-bytes";
    store.addFile("repo.bundle", folderId, bundle);
    store.addFile(
      "manifest.json",
      folderId,
      JSON.stringify({
        protocol: 2,
        mode: "seed",
        branch: "main",
        headTree: HEAD_TREE,
        repoName: "demo",
        files: [{ name: "repo.bundle", bytes: bundle.length, sha256: sha256(bundle) }],
      })
    );
    markStatus(store, folderId, "status.json", "seed_20260101T000000Z_main");

    const summary = await engine.runOnce();

    assert.equal(summary.results[0].state, "needs_human");
    assert.equal(summary.results[0].reason, "repo_creation_disabled");
    assert.equal(store.node(folderId).parent, inboxId, "seed stays in inbox for a human");
    const status = readJson(store, folderId, "status.json");
    assert.equal(status.state, "needs_human");
  });
});
