/**
 * Handoff across ONE daemon takeover (protocol 7+): the leases, and (protocol
 * 8+) the browsers connected to the old daemon, which the new one expects back.
 *
 * The replacing bridge makes a random nonce and sends it with `shutdown`; the
 * draining daemon writes its leases and connected browsers here, tagged with
 * that nonce, just before it exits; the bridge starts the new daemon with the same nonce
 * (TAKEOVER_NONCE_ENV). The new daemon loads the file only when the nonces
 * match, and deletes it either way — so a file left by an earlier takeover,
 * or found by a daemon started cold (no nonce), is never loaded. A missing,
 * partial or malformed file means no leases and no browsers, never an error.
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON_HANDOFF_FILE, TabId } from "../protocol";
import { BrowserKey, CHROME_KEY, isValidHostBrowserId } from "./browsers";

export interface HandoffLease {
  /** Global tab id, as every session knows it. */
  tabId: TabId;
  sessionId: string;
  agentLabel?: string;
  claimedAt: number;
  reason?: string;
  /** The tab's browser, its index and its own tab id there (ids survive only if the index does). */
  browser: BrowserKey;
  browserIndex: number;
  localTabId: TabId;
}

export function isValidTakeoverNonce(n: unknown): n is string {
  return typeof n === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(n);
}

export interface TakeoverHandoff {
  leases: HandoffLease[];
  /** Browser keys whose extension was connected to the old daemon when it handed off. */
  browsers: BrowserKey[];
}

const noHandoff = (): TakeoverHandoff => ({ leases: [], browsers: [] });

/** Write atomically (temp file + rename): a reader sees the whole file or none. */
export function writeTakeoverHandoff(
  runtimeDir: string,
  nonce: string,
  { leases, browsers }: TakeoverHandoff,
): void {
  const path = join(runtimeDir, DAEMON_HANDOFF_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({ nonce, writtenAt: Date.now(), pid: process.pid, leases, browsers }),
    { mode: 0o600 },
  );
  renameSync(tmp, path);
}

/** `chrome` or `engine:<valid host browser id>`. */
export function isBrowserKey(x: unknown): x is BrowserKey {
  return (
    typeof x === "string" &&
    (x === CHROME_KEY || (x.startsWith("engine:") && isValidHostBrowserId(x.slice("engine:".length))))
  );
}

function validLease(x: any): x is HandoffLease {
  return (
    !!x &&
    typeof x === "object" &&
    Number.isSafeInteger(x.tabId) &&
    typeof x.sessionId === "string" &&
    x.sessionId.length > 0 &&
    (x.agentLabel === undefined || typeof x.agentLabel === "string") &&
    Number.isFinite(x.claimedAt) &&
    (x.reason === undefined || typeof x.reason === "string") &&
    typeof x.browser === "string" &&
    Number.isInteger(x.browserIndex) &&
    Number.isSafeInteger(x.localTabId)
  );
}

/**
 * Read and delete the handoff file. Returns its contents only when it carries
 * `nonce`; otherwise (no nonce, other nonce, missing or unreadable) nothing.
 * The browser list is all or nothing: one bad entry and no browser is expected.
 */
export function takeTakeoverHandoff(runtimeDir: string, nonce: string | undefined): TakeoverHandoff {
  const path = join(runtimeDir, DAEMON_HANDOFF_FILE);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return noHandoff();
  }
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
  if (!isValidTakeoverNonce(nonce)) return noHandoff();
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.nonce !== nonce || !Array.isArray(parsed.leases)) return noHandoff();
    const listed = parsed.browsers;
    const browsers =
      Array.isArray(listed) && listed.every(isBrowserKey) ? [...new Set<BrowserKey>(listed)] : [];
    return { leases: parsed.leases.filter(validLease), browsers };
  } catch {
    return noHandoff();
  }
}
