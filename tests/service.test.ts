import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadRelayConfig, type RelayConfig } from "../src/relay/config.js";
import type { RelayEngine } from "../src/relay/engine.js";
import { RelayService } from "../src/relay/service.js";
import type { RelayFeedbackView, RelayRunSummary, SubmissionRow } from "../src/relay/types.js";

function makeConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  return {
    enabled: true,
    autoStart: false,
    driveRootName: "patch-relay",
    intervalSec: 3600,
    workdir: "unused",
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

/** Counts runs; never touches Drive or git. */
class CountingEngine {
  public runs = 0;

  async runOnce(): Promise<RelayRunSummary> {
    this.runs += 1;
    const stamp = new Date().toISOString();
    return {
      runId: `run-${this.runs}`,
      startedAt: stamp,
      finishedAt: stamp,
      processed: 0,
      skipped: 0,
      results: [],
      errors: [],
    };
  }

  async listSubmissions(): Promise<SubmissionRow[]> {
    return [];
  }

  async readFeedback(repo: string, submission: string): Promise<RelayFeedbackView> {
    return { repo, submission, state: "uploaded" };
  }
}

const started: RelayService[] = [];
// A ref'd timer left behind by a failing assertion would hang `node --test`
// instead of reporting the failure, so nothing outlives its test.
afterEach(() => {
  for (const service of started.splice(0)) service.stopWatch();
});

function makeService(config: RelayConfig, lines: string[] = []) {
  const engine = new CountingEngine();
  const service = new RelayService(engine as unknown as RelayEngine, config, (line) => {
    lines.push(line);
  });
  started.push(service);
  return { service, engine, lines };
}

/** Timer handles are the only observable for "was the timer really cleared?". */
function timers(service: RelayService): { timer?: unknown; idleTimer?: unknown } {
  return service as unknown as { timer?: unknown; idleTimer?: unknown };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(5);
  }
}

describe("relay service: plugin wake-up", () => {
  it("on-demand start runs nothing until the first MCP request", async () => {
    const { service, engine } = makeService(makeConfig());
    const view = service.startWatch({ onDemand: true });

    assert.equal(view.watching, true);
    assert.equal(view.onDemand, true);
    assert.equal(view.suspended, true);
    assert.equal(view.nextRunAt, undefined);

    await sleep(80);
    assert.equal(engine.runs, 0, "no Drive traffic before the plugin is used");

    const armedAt = Date.parse(String(view.lastActivityAt));
    await sleep(20); // so the wake timestamp is strictly later than the arm one
    service.wake();
    await waitFor(() => engine.runs === 1);
    const after = service.status();
    assert.equal(after.suspended, false);
    assert.ok(
      Date.parse(String(after.lastActivityAt)) > armedAt,
      "wake records the activity time"
    );
    service.stopWatch();
  });

  it("suspends after the idle window and wakes again on the next request", async () => {
    const { service, engine, lines } = makeService(
      makeConfig({ intervalSec: 0.15, idleSuspendSec: 0.05 })
    );
    service.startWatch({ onDemand: true });
    service.wake();
    await waitFor(() => engine.runs === 1);

    await waitFor(() => service.status().suspended);
    assert.ok(
      lines.some((line) => line.includes("suspended after")),
      "suspension is logged"
    );
    assert.equal(service.status().nextRunAt, undefined);
    // A run cannot prove the poll timer was cleared: the timer callback bails
    // out on `suspended` as well. The handle itself is the observable.
    assert.equal(timers(service).timer, undefined, "suspend clears the poll timer");

    const wakeLogs = lines.filter((line) => line.includes("woken by an MCP request")).length;
    assert.equal(wakeLogs, 1, "only the first wake() is logged so far");

    await sleep(400);
    assert.equal(engine.runs, 1, "a suspended loop stops polling");
    assert.equal(
      lines.filter((line) => line.includes("woken by an MCP request")).length,
      wakeLogs,
      "nothing woke the loop on its own"
    );

    service.wake();
    await waitFor(() => engine.runs === 2);
    assert.equal(service.status().suspended, false);
    assert.ok(lines.some((line) => line.includes("woken by an MCP request")));
    service.stopWatch();
  });

  it("keeps polling while requests keep arriving, across idle windows", async () => {
    // idleSuspendSec (0.4s) is shorter than the ~1.2s of steady activity and
    // every gap (100ms) is well under it, so the loop only survives if each
    // wake() restarts the idle countdown — with room for a slow CI scheduler.
    const { service, engine, lines } = makeService(
      makeConfig({ intervalSec: 0.05, idleSuspendSec: 0.4 })
    );
    service.startWatch({ onDemand: true });
    service.wake();

    for (let i = 0; i < 12; i++) {
      await sleep(100);
      service.wake();
    }

    assert.ok(engine.runs >= 3, `expected continuous polls, saw ${engine.runs}`);
    assert.equal(service.status().suspended, false);
    assert.ok(
      !lines.some((line) => line.includes("suspended after")),
      "activity kept the loop awake"
    );
    service.stopWatch();
  });

  it("wake() before startWatch and in a normal (non on-demand) watch is a no-op", async () => {
    const first = makeService(makeConfig());
    first.service.wake();
    await sleep(40);
    assert.equal(first.engine.runs, 0);

    const second = makeService(makeConfig());
    second.service.startWatch();
    await waitFor(() => second.engine.runs === 1);
    const before = second.service.status();
    second.service.wake();
    const after = second.service.status();
    assert.equal(after.onDemand, false);
    assert.equal(after.suspended, false);
    assert.equal(after.lastActivityAt, before.lastActivityAt);
    second.service.stopWatch();
  });

  it("stopWatch clears the idle timer so nothing wakes afterwards", async () => {
    const { service, engine } = makeService(
      makeConfig({ intervalSec: 0.05, idleSuspendSec: 0.05 })
    );
    service.startWatch({ onDemand: true });
    service.wake();
    await waitFor(() => engine.runs >= 1);
    service.stopWatch();

    const runs = engine.runs;
    service.wake(); // must not resume a stopped watch
    await sleep(120);
    assert.equal(engine.runs, runs);
    assert.equal(service.status().watching, false);
    assert.equal(service.status().nextRunAt, undefined, "no timer left behind");
    // nextRunAt is rewritten by a stale timer callback, so the handles are the
    // only proof that stopWatch actually cleared both timers.
    assert.equal(timers(service).timer, undefined, "poll timer cleared");
    assert.equal(timers(service).idleTimer, undefined, "idle timer cleared");
  });

  it("watch_start on an armed on-demand loop switches it to continuous polling", async () => {
    const { service, engine } = makeService(
      makeConfig({ intervalSec: 0.05, idleSuspendSec: 0.05 })
    );
    service.startWatch({ onDemand: true });
    assert.equal(service.status().suspended, true);

    const view = service.startWatch();
    assert.equal(view.onDemand, false);
    assert.equal(view.suspended, false);
    assert.equal(timers(service).idleTimer, undefined, "the idle timer is dropped on switch");

    await waitFor(() => engine.runs >= 2);
    await sleep(200); // longer than intervalSec and idleSuspendSec
    assert.equal(service.status().suspended, false, "continuous polling never suspends by itself");
    assert.equal(timers(service).idleTimer, undefined, "and never re-arms one");
    service.stopWatch();
  });

  it("reports no next run while a check is in flight", async () => {
    let release!: () => void;
    const engine = {
      runs: 0,
      async runOnce() {
        this.runs += 1;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          runId: "slow",
          startedAt: "",
          finishedAt: "",
          processed: 0,
          skipped: 0,
          results: [],
          errors: [],
        };
      },
      async listSubmissions() {
        return [];
      },
      async readFeedback(repo: string, submission: string) {
        return { repo, submission, state: null };
      },
    };
    const service = new RelayService(engine as unknown as RelayEngine, makeConfig(), () => {});
    started.push(service);
    service.startWatch();

    await waitFor(() => engine.runs === 1);
    const during = service.status();
    assert.equal(during.running, true);
    assert.equal(during.nextRunAt, undefined, "no stale next run while one is executing");

    release();
    await waitFor(() => service.status().running === false);
    assert.ok(service.status().nextRunAt, "the next run is scheduled once the check ends");
    service.stopWatch();
  });

  it("an explicit check_now runs while the plugin is dormant, without arming the timer", async () => {
    const { service, engine } = makeService(makeConfig());
    service.startWatch({ onDemand: true });
    assert.equal(service.status().suspended, true);

    const result = await service.checkNow({ wait: true });
    assert.equal(result.started, true);
    assert.equal(engine.runs, 1);

    const after = service.status();
    assert.equal(after.suspended, true, "check_now does not turn the loop back on");
    assert.equal(after.nextRunAt, undefined);
    service.stopWatch();
  });

  it("idleSuspendSec = 0 keeps the loop running (wake-up start only)", async () => {
    const { service, engine } = makeService(
      makeConfig({ intervalSec: 0.05, idleSuspendSec: 0 })
    );
    service.startWatch({ onDemand: true });
    service.wake();
    await waitFor(() => engine.runs >= 3);
    assert.equal(service.status().suspended, false);
    service.stopWatch();
  });

  it("a failing background check does not become an unhandled rejection", async () => {
    // With wait:false nobody awaits the run; without the catch in checkNow the
    // rejection would kill the whole server (node:test would also flag it).
    const engine = {
      async runOnce(): Promise<never> {
        throw new Error("drive exploded");
      },
      async listSubmissions() {
        return [];
      },
      async readFeedback(repo: string, submission: string) {
        return { repo, submission, state: null };
      },
    };
    const service = new RelayService(engine as unknown as RelayEngine, makeConfig(), () => {});
    started.push(service);

    const first = await service.checkNow({ wait: false });
    assert.equal(first.started, true);
    await waitFor(() => service.status().running === false);
    assert.equal(service.status().lastError, "drive exploded");

    // A waiting caller still sees the failure.
    await assert.rejects(service.checkNow({ wait: true }), /drive exploded/);
    assert.equal(service.status().running, false);
  });

  it("a continuous watch holds the event loop open (relay --watch regression)", async () => {
    // In-process this cannot be observed: the test runner keeps the loop alive.
    // A child process that does nothing but startWatch() exits immediately if
    // the poll timer is unref'd, which is exactly how the CLI used to break.
    const serviceUrl = new URL("../src/relay/service.js", import.meta.url).href;
    const script = [
      `import { RelayService } from ${JSON.stringify(serviceUrl)};`,
      "const engine = {",
      '  async runOnce() { console.log("CHECK_RAN"); return { runId: "r", startedAt: "", finishedAt: "", processed: 0, skipped: 0, results: [], errors: [] }; },',
      "  async listSubmissions() { return []; },",
      '  async readFeedback() { return { repo: "r", submission: "s", state: null }; },',
      "};",
      "const config = { enabled: true, autoStart: false, driveRootName: 'patch-relay', intervalSec: 3600,",
      "  workdir: '.', push: 'relay-branch', allowRepoCreate: false, maxSubmissionsPerRun: 1,",
      "  testTimeoutSec: 1, maxLogBytes: 1000, maxFileBytes: 1000, claimLeaseSec: 60,",
      "  idleSuspendSec: 300, gitUserName: 't', gitUserEmail: 't@t', repos: {}, warnings: [] };",
      "const service = new RelayService(engine, config, (line) => console.log(line));",
      "service.startWatch();",
    ].join("\n");

    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let exited = false;
    let exitCode: number | null = null;
    let spawnError: Error | undefined;
    child.stdout.on("data", (chunk) => (out += chunk.toString()));
    child.stderr.on("data", (chunk) => (err += chunk.toString()));
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
    });

    try {
      // Wait for the first poll rather than for a fixed delay: a correct child
      // may take seconds to start on a cold CI machine, a broken one exits at once.
      const deadline = Date.now() + 15_000;
      while (!out.includes("CHECK_RAN") && !exited && Date.now() < deadline) {
        await sleep(25);
      }
      if (spawnError) throw spawnError;
      assert.ok(
        !exited,
        `a free-running watch must keep the process alive (exited with ${exitCode}; stderr: ${err.slice(0, 400)})`
      );
      assert.match(out, /CHECK_RAN/, `the first check must actually run (stderr: ${err.slice(0, 400)})`);
    } finally {
      if (!exited) {
        child.kill();
        await new Promise<void>((resolve) => {
          if (exited) return resolve();
          child.once("exit", () => resolve());
          setTimeout(resolve, 2000).unref();
        });
      }
    }
  });
});

describe("relay config: idle-suspend and discovery", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  });

  function tempConfig(contents: object): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cfg-"));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, "relay.config.json"), JSON.stringify(contents), "utf8");
    return dir;
  }

  it("defaults idleSuspendSec to 300 and accepts 0 to disable suspension", () => {
    const dir = tempConfig({ repos: { demo: { remote: "acme/demo" } } });
    assert.equal(loadRelayConfig({}, dir).idleSuspendSec, 300);

    const zero = tempConfig({ idleSuspendSec: 0, repos: { demo: { remote: "acme/demo" } } });
    assert.equal(loadRelayConfig({}, zero).idleSuspendSec, 0);

    const fromEnv = loadRelayConfig({ GDRIVE_RELAY_IDLE_SUSPEND_SEC: "45" }, dir);
    assert.equal(fromEnv.idleSuspendSec, 45);
  });

  it("keeps a fractional env value instead of truncating it to the 0 sentinel", () => {
    const dir = tempConfig({ repos: { demo: { remote: "acme/demo" } } });
    assert.equal(
      loadRelayConfig({ GDRIVE_RELAY_IDLE_SUSPEND_SEC: "0.5" }, dir).idleSuspendSec,
      0.5
    );
    assert.equal(
      loadRelayConfig({ GDRIVE_RELAY_IDLE_SUSPEND_SEC: "0" }, dir).idleSuspendSec,
      0
    );
    assert.equal(
      loadRelayConfig({ GDRIVE_RELAY_IDLE_SUSPEND_SEC: "soon" }, dir).idleSuspendSec,
      300,
      "garbage falls back to the default"
    );
  });

  it("accepts a quoted number for idleSuspendSec", () => {
    const dir = tempConfig({
      idleSuspendSec: "120",
      repos: { demo: { remote: "acme/demo" } },
    });
    assert.equal(loadRelayConfig({}, dir).idleSuspendSec, 120);
  });

  it("falls back to the config shipped next to the server when cwd has none", () => {
    const shipped = fileURLToPath(new URL("../../relay.config.json", import.meta.url));
    if (!fs.existsSync(shipped)) {
      // A checkout without relay.config.json cannot exercise the fallback.
      return;
    }
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cfg-empty-"));
    tempDirs.push(empty);
    assert.equal(loadRelayConfig({}, empty).configPath, shipped);
  });

  it("finds relay.config.json in the working directory when the client sets one", () => {
    const dir = tempConfig({ repos: { demo: { remote: "acme/demo" } } });
    const config = loadRelayConfig({}, dir);
    assert.equal(config.configPath, path.join(dir, "relay.config.json"));
    assert.deepEqual(Object.keys(config.repos), ["demo"]);
  });

  it("GDRIVE_RELAY_CONFIG wins over the working-directory file", () => {
    const dir = tempConfig({ repos: { cwd: { remote: "acme/cwd" } } });
    const other = tempConfig({ repos: { env: { remote: "acme/env" } } });
    const config = loadRelayConfig(
      { GDRIVE_RELAY_CONFIG: path.join(other, "relay.config.json") },
      dir
    );
    assert.equal(config.configPath, path.join(other, "relay.config.json"));
    assert.deepEqual(Object.keys(config.repos), ["env"]);
  });
});
