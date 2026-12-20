/**
 * Multi-browser routing helpers for the daemon (pure — no sockets).
 *
 * The daemon serves one socket per browser: `chrome` (the user's own Chrome,
 * dialling the classic relay port) and `engine:<hostBrowserId>` (each host
 * engine browser, dialling the engine relay port). Tab ids must stay numeric
 * in every tool schema, so each browser gets an INDEX and its tab ids are
 * offset by `index * TAB_ID_STRIDE`. Chrome is index 0, so the user's tab ids
 * are unchanged and pre-version bridges see exactly what they saw before.
 *
 * Chrome tab ids are int32, far below the stride; the largest index keeps
 * every global id under Number.MAX_SAFE_INTEGER.
 */

import type { BrowserChoice, BrowserKind, TabId, TabInfo } from "../protocol";

export const TAB_ID_STRIDE = 1_000_000_000_000; // 1e12
/** Engine indices live in [1, ENGINE_INDEX_SLOTS]; 8000 * 1e12 < 2^53. */
export const ENGINE_INDEX_SLOTS = 8000;
export const CHROME_KEY = "chrome";

export type BrowserKey = string; // "chrome" | `engine:${hostBrowserId}`

export function engineKey(hostBrowserId: string): BrowserKey {
  return `engine:${hostBrowserId}`;
}

export function kindOfKey(key: BrowserKey): BrowserKind {
  return key === CHROME_KEY ? "chrome" : "engine";
}

/** A valid host browser id: short, printable, no separators that could confuse a key. */
export function isValidHostBrowserId(id: string | undefined | null): id is string {
  return !!id && /^[A-Za-z0-9._-]{1,128}$/.test(id);
}

/**
 * Parse the extension's `?browser=` query for a socket arriving on a given
 * relay. The classic relay accepts only chrome (absent query = chrome, which
 * is what every installed user extension sends); the engine relay accepts
 * only `engine:<hostBrowserId>`. Anything else is refused, so an engine browser can
 * never displace the user's Chrome socket and vice versa.
 */
export function parseBrowserParam(
  url: string | undefined,
  relay: "chrome" | "engine",
): { ok: true; key: BrowserKey } | { ok: false; reason: string } {
  let raw: string | null = null;
  try {
    raw = new URL(url ?? "/", "ws://127.0.0.1").searchParams.get("browser");
  } catch {
    return { ok: false, reason: "bad url" };
  }
  if (relay === "chrome") {
    if (raw === null || raw === "" || raw === CHROME_KEY)
      return { ok: true, key: CHROME_KEY };
    return { ok: false, reason: `browser=${raw} is not accepted on the chrome relay` };
  }
  const m = /^engine:(.+)$/.exec(raw ?? "");
  if (!m || !isValidHostBrowserId(m[1]))
    return { ok: false, reason: `engine relay needs browser=engine:<hostBrowserId> (got ${raw ?? "none"})` };
  return { ok: true, key: engineKey(m[1]) };
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Assigns each browser a stable index for the daemon's life. Engine indices
 * come from a hash of the host browser id (linear-probed on collision) so its
 * engine tab ids usually survive a daemon restart too.
 */
export class BrowserIndex {
  private byKey = new Map<BrowserKey, number>([[CHROME_KEY, 0]]);
  private byIndex = new Map<number, BrowserKey>([[0, CHROME_KEY]]);

  indexOf(key: BrowserKey): number {
    const known = this.byKey.get(key);
    if (known !== undefined) return known;
    let idx = 1 + (fnv1a(key) % ENGINE_INDEX_SLOTS);
    for (let n = 0; this.byIndex.has(idx); n++) {
      if (n > ENGINE_INDEX_SLOTS) throw new Error("no free browser index");
      idx = 1 + (idx % ENGINE_INDEX_SLOTS);
    }
    this.byKey.set(key, idx);
    this.byIndex.set(idx, key);
    return idx;
  }

  /**
   * Give `key` the index a replaced daemon gave it, so tab ids carried over
   * in a takeover handoff keep naming the same tabs. True when `key` now has
   * exactly that index (already, or newly assigned because it was free).
   */
  adopt(key: BrowserKey, index: number): boolean {
    const known = this.byKey.get(key);
    if (known !== undefined) return known === index;
    if (key === CHROME_KEY || !Number.isInteger(index) || index < 1 || index > ENGINE_INDEX_SLOTS)
      return false;
    if (this.byIndex.has(index)) return false;
    this.byKey.set(key, index);
    this.byIndex.set(index, key);
    return true;
  }

  keyOf(index: number): BrowserKey | undefined {
    return this.byIndex.get(index);
  }

  toGlobal(key: BrowserKey, localId: TabId): TabId {
    return this.indexOf(key) * TAB_ID_STRIDE + localId;
  }

  /** Global tab id → owning browser + the browser's own tab id. */
  fromGlobal(globalId: TabId): { key: BrowserKey | undefined; localId: TabId } {
    const idx = Math.floor(globalId / TAB_ID_STRIDE);
    return { key: this.keyOf(idx), localId: globalId - idx * TAB_ID_STRIDE };
  }
}

/** Browsers a bridge session may reach: chrome, plus its own engine browser. */
export function reachableKeys(hostBrowserId: string | undefined): BrowserKey[] {
  return isValidHostBrowserId(hostBrowserId) ? [CHROME_KEY, engineKey(hostBrowserId)] : [CHROME_KEY];
}

/**
 * Resolve a tool-level browser choice to one browser key. "auto" picks chrome
 * while the user's extension is connected, else this bridge's engine browser
 * (else chrome, which yields the usual "extension not connected" error).
 */
export function resolveChoice(
  choice: BrowserChoice | undefined,
  hostBrowserId: string | undefined,
  isConnected: (key: BrowserKey) => boolean,
  opts: { preferEngine?: boolean } = {},
): { ok: true; key: BrowserKey } | { ok: false; error: string } {
  const own = isValidHostBrowserId(hostBrowserId) ? engineKey(hostBrowserId) : undefined;
  if (choice === "engine") {
    if (!own)
      return {
        ok: false,
        error:
          "no engine browser for this session: the engine browser is only reachable when the bridge runs with BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID set",
      };
    return { ok: true, key: own };
  }
  if (choice === "chrome" || !own) return { ok: true, key: CHROME_KEY };
  // auto. `preferEngine` (open_tab with show:true): the engine browser when
  // it is connected — showing a page means the host application's viewer.
  if (opts.preferEngine && isConnected(own)) return { ok: true, key: own };
  if (isConnected(CHROME_KEY)) return { ok: true, key: CHROME_KEY };
  return { ok: true, key: own };
}

/** Stamp a browser's tab into the global namespace (id offset + `browser`). */
export function globalizeTab<T extends TabInfo>(
  idx: BrowserIndex,
  key: BrowserKey,
  t: T,
): T {
  return { ...t, id: idx.toGlobal(key, t.id), browser: kindOfKey(key) };
}

function mapTabRef<T extends { id: TabId } | null | undefined>(
  idx: BrowserIndex,
  key: BrowserKey,
  ref: T,
): T {
  if (!ref || typeof ref.id !== "number") return ref;
  return { ...ref, id: idx.toGlobal(key, ref.id) };
}

/**
 * Translate the tab ids inside an extension RESULT into the global namespace.
 * Only the command kinds whose results carry tab ids need it.
 */
export function globalizeResult(
  idx: BrowserIndex,
  key: BrowserKey,
  kind: string,
  result: any,
): any {
  if (result == null || typeof result !== "object") return result;
  switch (kind) {
    case "tabs_query":
      return Array.isArray(result)
        ? result.map((t: TabInfo) => globalizeTab(idx, key, t))
        : result;
    case "tabs_create": {
      const out = globalizeTab(idx, key, result);
      if ("previousActiveTab" in result)
        out.previousActiveTab = mapTabRef(idx, key, result.previousActiveTab);
      return out;
    }
    case "get_focused_tab":
      return mapTabRef(idx, key, result);
    case "bring_to_front":
    case "show_tab": {
      // Chrome raises (previousActiveTab); the engine browser shows (tabId).
      const out = { ...result };
      if ("previousActiveTab" in result)
        out.previousActiveTab = mapTabRef(idx, key, result.previousActiveTab);
      if (typeof result.tabId === "number") out.tabId = idx.toGlobal(key, result.tabId);
      return out;
    }
    case "tabs_remove":
      return typeof result.closed === "number"
        ? { ...result, closed: idx.toGlobal(key, result.closed) }
        : result;
    default:
      return result;
  }
}

/**
 * Translate the tab id a browser's refusal message names (its own, local id)
 * to the global id the agent uses. Only whole-number matches of that local id
 * are replaced; chrome (index 0) is unchanged.
 */
export function globalizeRefusal(
  idx: BrowserIndex,
  key: BrowserKey,
  message: string,
  localId: TabId | undefined,
): string {
  if (localId === undefined || !Number.isInteger(localId)) return message;
  const globalId = idx.toGlobal(key, localId);
  if (globalId === localId) return message;
  return message.replace(new RegExp(`(?<![0-9])${localId}(?![0-9])`, "g"), String(globalId));
}

/** Translate env popup events' tab ids (the popup's own id) to global. */
export function globalizeEnv<E extends { events?: any[] } | undefined>(
  idx: BrowserIndex,
  key: BrowserKey,
  env: E,
): E {
  if (!env?.events?.length) return env;
  return {
    ...env,
    events: env.events.map((ev) =>
      ev && ev.kind === "popup" && typeof ev.tabId === "number"
        ? { ...ev, tabId: idx.toGlobal(key, ev.tabId) }
        : ev,
    ),
  };
}

/** Does `host` fall under a cookie/URL host or domain filter? */
export function hostMatches(host: string, domainOrHost: string): boolean {
  const d = domainOrHost.replace(/^\./, "").toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}
