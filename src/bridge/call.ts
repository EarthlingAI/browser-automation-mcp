/**
 * State belonging to one tool call.
 *
 * The MCP SDK starts a session's requests without waiting for earlier ones, so
 * calls overlap. Anything a call gathers for its own result, and the tab it
 * acts on, lives here rather than on the session: on the session, a call that
 * finishes first would carry off another tab's events, or snapshot whichever
 * tab was claimed last.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { BridgeTabMeta, SettleOptions, TabEnvState, TabId } from "../protocol";

export class ToolCall {
  /** Environment reported by this call's own round trips, per tab. */
  readonly env = new Map<TabId, TabEnvState>();
  /** Identity of the tab this call acted on, for the result's `surface`. */
  acted?: BridgeTabMeta;
  /** Settle policy for the call's first settle-capable command. */
  settle?: SettleOptions;

  /** `tab`: what an omitted tabId means, fixed when the call starts; then the tab acted on. */
  constructor(public tab?: TabId) {}
}

const calls = new AsyncLocalStorage<ToolCall>();

export function runToolCall<T>(call: ToolCall, fn: () => Promise<T>): Promise<T> {
  return calls.run(call, fn);
}

/** The tool call this code runs for; undefined outside one. */
export function currentCall(): ToolCall | undefined {
  return calls.getStore();
}
