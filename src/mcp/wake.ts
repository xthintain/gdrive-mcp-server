import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * Requests that mean "an agent is actually using the plugin". Handshake and
 * discovery traffic (initialize, tools/list, ping, notifications) is ignored so
 * a client connecting at startup does not wake the relay by itself.
 */
const ACTIVITY_METHODS = new Set(["tools/call", "resources/read", "prompts/get"]);

export function isActivityMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const method = (message as { method?: unknown }).method;
  return typeof method === "string" && ACTIVITY_METHODS.has(method);
}

/**
 * Plugin wake-up: every real MCP request the server receives nudges the relay
 * loop (`RelayService.wake`). In on-demand mode that resumes a suspended watch
 * and restarts its idle countdown, so the relay only polls Drive while an agent
 * is actually working with this server.
 *
 * Hooking the transport instead of the 20 tool handlers keeps the woken signal
 * complete (resources and prompts count too) and the server factory unchanged.
 * `wake()` can never throw here: a broken relay must not break the MCP session.
 */
export function attachRelayWake(transport: Transport, relay: { wake(): void }): void {
  const original = transport.onmessage;
  transport.onmessage = (message, extra) => {
    if (isActivityMessage(message)) {
      try {
        relay.wake();
      } catch (err) {
        console.error(
          `[relay] wake failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    original?.(message, extra);
  };
}
