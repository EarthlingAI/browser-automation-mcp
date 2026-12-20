/**
 * Lease handoff across ONE daemon takeover (protocol 7+).
 *
 * The replacing bridge makes a random nonce and sends it with `shutdown`; the
 * draining daemon writes its leases here, tagged with that nonce, just before
 * it exits; the bridge starts the new daemon with the same nonce
 * (TAKEOVER_NONCE_ENV). The new daemon loads the file only when the nonces
 * match, and deletes it either way — so a file left by an earlier takeover,
 * or found by a daemon started cold (no nonce), is never loaded. A missing,
 * partial or malformed file means no leases, never an error.
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON_HANDOFF_FILE, TabId } from "../protocol";
import type { BrowserKey } from "./browsers";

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

/** Write atomically (temp file + rename): a reader sees the whole file or none. */
export function writeLeaseHandoff(runtimeDir: string, nonce: string, leases: HandoffLease[]): void {
  const path = join(runtimeDir, DAEMON_HANDOFF_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({ nonce, writtenAt: Date.now(), pid: process.pid, leases }),
    { mode: 0o600 },
  );
  renameSync(tmp, path);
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
 * Read and delete the handoff file. Returns its leases only when it carries
 * `nonce`; otherwise (no nonce, other nonce, missing or unreadable) none.
 */
export function takeLeaseHandoff(runtimeDir: string, nonce: string | undefined): HandoffLease[] {
  const path = join(runtimeDir, DAEMON_HANDOFF_FILE);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
  if (!isValidTakeoverNonce(nonce)) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.nonce !== nonce || !Array.isArray(parsed.leases)) return [];
    return parsed.leases.filter(validLease);
  } catch {
    return [];
  }
}
