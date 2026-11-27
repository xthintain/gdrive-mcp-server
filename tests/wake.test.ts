import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { attachRelayWake, isActivityMessage } from "../src/mcp/wake.js";

describe("plugin wake-up hook", () => {
  it("treats tool calls, resource reads and prompt gets as activity", () => {
    assert.equal(isActivityMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }), true);
    assert.equal(isActivityMessage({ jsonrpc: "2.0", id: 2, method: "resources/read" }), true);
    assert.equal(isActivityMessage({ jsonrpc: "2.0", id: 3, method: "prompts/get" }), true);
  });

  it("ignores handshake, discovery, notifications and responses", () => {
    assert.equal(isActivityMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }), false);
    assert.equal(isActivityMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }), false);
    assert.equal(isActivityMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), false);
    assert.equal(isActivityMessage({ jsonrpc: "2.0", id: 1, result: {} }), false);
    assert.equal(isActivityMessage(null), false);
    assert.equal(isActivityMessage("tools/call"), false);
  });

  it("works when the transport has no handler yet (the production shape)", () => {
    // index.ts attaches the hook before server.connect(), and the real stdio
    // transport only installs its handler inside connect().
    const transport: { onmessage?: (message: unknown, extra?: unknown) => void } = {};
    const relay = { wakes: 0, wake() { this.wakes += 1; } };

    attachRelayWake(transport as never, relay);
    assert.equal(typeof transport.onmessage, "function");

    assert.doesNotThrow(() => {
      transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    });
    assert.equal(relay.wakes, 1);
  });

  it("wakes on resource reads and prompt gets too", () => {
    const transport: { onmessage?: (message: unknown, extra?: unknown) => void } = {
      onmessage: () => {},
    };
    let wakes = 0;
    attachRelayWake(transport as never, { wake: () => (wakes += 1) });

    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "resources/read" });
    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "prompts/get" });
    assert.equal(wakes, 2);
  });

  it("wakes the relay and still forwards the message and its extra info", () => {
    const seen: unknown[] = [];
    const transport: { onmessage?: (message: unknown, extra?: unknown) => void } = {
      onmessage: (message, extra) => seen.push([message, extra]),
    };
    const relay = { wakes: 0, wake() { this.wakes += 1; } };

    attachRelayWake(transport as never, relay);

    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: {} };
    const extra = { requestInfo: { headers: {} } };
    transport.onmessage?.(call, extra);
    assert.equal(relay.wakes, 1);
    assert.deepEqual(seen, [[call, extra]]);

    transport.onmessage?.({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(relay.wakes, 1, "discovery traffic does not wake the relay");
    assert.equal(seen.length, 2);
  });

  it("a throwing wake never breaks the MCP session", () => {
    const seen: unknown[] = [];
    const transport: { onmessage?: (message: unknown, extra?: unknown) => void } = {
      onmessage: (message) => seen.push(message),
    };
    attachRelayWake(transport as never, {
      wake() {
        throw new Error("boom");
      },
    });

    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      const call = { jsonrpc: "2.0", id: 1, method: "tools/call" };
      transport.onmessage?.(call);
      assert.deepEqual(seen, [call], "the request still reaches the server");
    } finally {
      console.error = original;
    }
    assert.ok(
      errors.some((line) => line.includes("wake failed") && line.includes("boom")),
      "the failure is logged to stderr"
    );
  });

  it("chains onto an existing onmessage handler", () => {
    const order: string[] = [];
    const transport: { onmessage?: (message: unknown) => void } = {
      onmessage: () => order.push("server"),
    };
    attachRelayWake(transport as never, { wake: () => order.push("wake") });

    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/call" });
    assert.deepEqual(order, ["wake", "server"], "wake runs before the server handler");
  });
});
