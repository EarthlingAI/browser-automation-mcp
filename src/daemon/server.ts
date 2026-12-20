import { createServer, Server, Socket } from "node:net";
import {
  mkdirSync,
  writeFileSync,
  unlinkSync,
  appendFileSync,
  statSync,
  renameSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import {
  BridgeRequest,
  BrowserChoice,
  BridgeResponse,
  ExtRequest,
  ExtMessage,
  ExtResponse,
  ExtCommand,
  ExtEvent,
  ExtCancelUserWait,
  IndicatorState,
  Lease,
  TabInfo,
  TabId,
  TabEnvState,
  resolveExtPort,
  resolveEngineExtPort,
  DAEMON_PORT_FILE,
  DAEMON_TOKEN_FILE,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_DRAINING_KIND,
  DAEMON_DRAINING_MESSAGE,
  DaemonClosing,
  TAKEOVER_NONCE_ENV,
  BROWSER_EXTENSION_ORIGIN,
} from "../protocol";
import { TabLeaseManager } from "./leases";
import {
  HandoffLease,
  isBrowserKey,
  isValidTakeoverNonce,
  takeTakeoverHandoff,
  writeTakeoverHandoff,
} from "./handoff";
import { refreshDaemonLockTimestamp } from "./spawn";
import { extTimeoutError, inferExtTimeout } from "./timeouts";
import {
  BrowserIndex,
  BrowserKey,
  CHROME_KEY,
  engineKey,
  globalizeEnv,
  globalizeRefusal,
  globalizeResult,
  globalizeTab,
  hostMatches,
  isValidHostBrowserId,
  kindOfKey,
  parseBrowserParam,
  reachableKeys,
  resolveChoice,
} from "./browsers";

/**
 * Recovery hint surfaced when the WebSocket between the daemon and the MV3
 * extension is not open at call time. The actionable user-side fix is always
 * the same: reload the unpacked extension at chrome://extensions. The agent
 * cannot programmatically fix this from inside the MCP — the message is for
 * the user via the agent's error surfacing.
 */
const EXT_DISCONNECT_RECOVERY_HINT =
  "extension not connected — reload the Browser Automation Bridge extension at chrome://extensions";

/** Same shape for an engine browser: the engine owns its lifecycle, not the user. */
const ENGINE_DISCONNECT_RECOVERY_HINT =
  "the engine browser is not connected — the host application starts it; retry shortly, and if it stays down ask the user to check the host application";

/**
 * Chrome tab-group title prefix when an agent claims a tab. Default "Automation"
 * keeps the MCP shippable as a generic standalone tool. Host platforms (e.g.
 * a host application) can override via the `BROWSER_EXTENSION_TAB_GROUP_LABEL` env var
 * to brand the user-visible tab grouping without forking the MCP — set it in
 * the host's `.mcp.json` env block for `browser-automation-mcp`. The daemon
 * reads it once at startup and stamps it onto every `IndicatorState` so the
 * extension can render the group title without needing its own config plumbing.
 *
 * Read once at module load: a changed value takes effect when the daemon next
 * starts.
 */
const TAB_GROUP_BRAND =
  process.env.BROWSER_EXTENSION_TAB_GROUP_LABEL?.trim() || "Automation";

interface BridgeClient {
  socket: Socket;
  sessionId: string;
  agentLabel?: string;
  buffer: string;
  /** Absent for pre-version bridges (served chrome-only, exactly as before). */
  protocolVersion?: number;
  /** Host browser identity; unlocks this bridge's own engine browser. */
  hostBrowserId?: string;
}

export async function startDaemon(runtimeDir: string): Promise<void> {
  // Last-ditch safety net: never let a stray socket error bring the daemon down.
  process.on("uncaughtException", (err) => {
    console.error(`[daemon] uncaughtException: ${err.stack ?? err.message}`);
  });
  process.on("unhandledRejection", (err) => {
    console.error(`[daemon] unhandledRejection: ${err}`);
  });
  mkdirSync(runtimeDir, { recursive: true });
  // Bridge subscribe-token: random per daemon boot, never user-visible. The bridge reads it
  // from the runtime dir alongside the port. The extension does NOT use this — it is gated
  // by Origin-header check instead (see verifyClient below).
  const token = randomBytes(24).toString("hex");
  const leases = new TabLeaseManager();

  const bySession = new Map<string, BridgeClient>();
  // One socket per browser: "chrome" (the user's Chrome) and each
  // "engine:<hostBrowserId>". Replace-on-reconnect is per browser key.
  const extSockets = new Map<BrowserKey, WebSocket>();
  const browserIdx = new BrowserIndex();
  // Every connected bridge socket (subscribed or not): a drain ends them all.
  const bridgeClients = new Set<BridgeClient>();
  /**
   * Takeover drain (protocol 7). `shuttingDown`: a newer bridge's shutdown
   * was accepted — requests already in flight finish, every new one except
   * subscribe is refused `daemon_draining` before it runs. `exiting`: none
   * is left in flight; the daemon is on its way out and reads nothing more.
   * `inFlight` counts bridge requests read and not yet answered.
   */
  let shuttingDown = false;
  let exiting = false;
  let inFlight = 0;
  let takeoverNonce: string | undefined;
  /**
   * Carried leases (from the daemon this one replaced) whose tab has not yet
   * been seen in its browser since: checked against the browser's own tab
   * list when it connects (chrome) or confirms (engine), and dropped if gone.
   */
  const unverifiedCarried = new Map<BrowserKey, Set<TabId>>();
  const pendingExt = new Map<string, (m: ExtResponse) => void>();
  // Extension requests waiting for the user to let go of the page (user_hold).
  const userHolds = new Set<string>();
  const tabsCache = new Map<TabId, TabInfo>();
  /**
   * Per-tab environment state captured off the most recent extension response
   * (ok OR error) and consumed by the NEXT bridge `exec` response for that tab.
   * Last-write-wins per tab: when two sessions drive the SAME tab concurrently
   * one exec may consume the other's event batch — acceptable, since standing
   * states are re-stamped by the extension on every response and drained
   * events surface to *an* agent driving that tab rather than nobody.
   */
  const envByTab = new Map<TabId, TabEnvState>();

  // ─── liveness journal (dropout forensics) ──────────────────────
  //
  // Append-only jsonl of connectivity events (daemon boot, extension WS
  // open/close/replaced, SW hello, bridge subscribe/close, per-command
  // extension timeouts). Exists to answer "why did the extension drop?"
  // after the fact — the disconnect cause is otherwise lost with the daemon's
  // stderr. Size-capped: rotates to `.1` (single generation) at ~512KB.
  const journalPath = join(runtimeDir, "liveness.jsonl");
  const JOURNAL_MAX_BYTES = 512 * 1024;
  function journal(event: string, fields: Record<string, unknown> = {}): void {
    try {
      try {
        if (statSync(journalPath).size > JOURNAL_MAX_BYTES) {
          renameSync(journalPath, `${journalPath}.1`);
        }
      } catch {
        // No journal file yet — the append below creates it.
      }
      appendFileSync(
        journalPath,
        JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) +
          "\n",
      );
    } catch {
      // Fail-soft: forensics must never break live traffic.
    }
  }
  journal("daemon_boot", { pid: process.pid });
  /**
   * Why and when the extension last went away — folded into the
   * "extension not connected" error so the agent sees the probable cause
   * (SW killed? daemon replaced it? clean close?) and how stale it is.
   */
  const lastExtDisconnect = new Map<BrowserKey, { at: number; cause: string; code: number }>();

  /**
   * A browser whose socket dropped (rather than being closed on purpose) a
   * moment ago is expected back: its worker was stopped or restarted and
   * redials on its next start (reconnect backoff capped at 15 s; a stopped
   * MV3 worker restarts on its keep-alive alarm, every 24 s). A call that
   * finds it disconnected then waits for its next connection — the
   * connection itself is the signal — bounded by the call's own deadline,
   * instead of failing at once. A deliberate close (1000/1005), a browser
   * never seen by this daemon, or one gone longer than this fails at once.
   * A browser the takeover handoff lists as connected to the old daemon is
   * expected back the same way, as if it dropped at this daemon's boot.
   */
  const RECONNECT_EXPECTED_MS = 30_000;
  const socketWaiters = new Map<BrowserKey, Set<() => void>>();
  function reconnectExpected(key: BrowserKey): boolean {
    const last = lastExtDisconnect.get(key);
    if (!last || last.code === 1000 || last.code === 1005) return false;
    return Date.now() - last.at <= RECONNECT_EXPECTED_MS;
  }

  const isConnected = (key: BrowserKey): boolean =>
    extSockets.get(key)?.readyState === WebSocket.OPEN;

  // Host browsers whose CURRENT socket's extension is confirmed (its guard
  // holds the host's claimable set and can serve) — STATE, set from the
  // `hello` flag or the `engine_confirmed` event, whichever arrives first.
  // Cleared when that socket closes or is replaced; the extension states it
  // again on reconnect.
  const engineConfirmed = new Set<BrowserKey>();
  function markConfirmed(key: BrowserKey, via: "hello" | "event"): void {
    if (key === CHROME_KEY || engineConfirmed.has(key)) return;
    engineConfirmed.add(key);
    journal("engine_confirmed", { browser: key, via });
    settleReadyWaiters(key);
    verifyCarried(key);
  }
  const isReady = (key: BrowserKey): boolean =>
    isConnected(key) && engineConfirmed.has(key);
  // `await_engine` callers parked until their host browser is ready.
  const readyWaiters = new Map<BrowserKey, Set<() => void>>();
  function settleReadyWaiters(key: BrowserKey): void {
    const waiters = readyWaiters.get(key);
    if (!waiters) return;
    readyWaiters.delete(key);
    for (const done of waiters) done();
  }
  /** Resolve once `key` is connected and confirmed; reject after `timeoutMs`. */
  function awaitReady(key: BrowserKey, timeoutMs: number): Promise<void> {
    if (isReady(key)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let waiters = readyWaiters.get(key);
      if (!waiters) readyWaiters.set(key, (waiters = new Set()));
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiters!.delete(done);
        if (!waiters!.size && readyWaiters.get(key) === waiters) readyWaiters.delete(key);
        const e: any = new Error(
          `the engine browser did not connect and become ready within ${Math.round(timeoutMs / 1000)}s`,
        );
        e.kind = "engine_wait_timeout";
        reject(e);
      }, timeoutMs);
      waiters.add(done);
    });
  }

  const extPort = resolveExtPort();
  const engineExtPort = resolveEngineExtPort();
  // Fail-fast on bind failure: another daemon already owns the relay port. Track a `wsStarted`
  // flag flipped inside `listening` so any pre-listening error (EADDRINUSE, EACCES, …) is fatal,
  // while post-listening errors stay logged-and-ignored as before.
  let wsStarted = false;
  const wss = new WebSocketServer({
    port: extPort,
    host: "127.0.0.1",
    // Origin gate: only our extension's chrome-extension:// URL is accepted. Web pages
    // get https://… origins which browsers set and JS cannot override, so this blocks
    // any malicious page that finds the loopback port — no user-visible token needed.
    verifyClient: (info, done) => {
      const origin = info.origin;
      const browser = parseBrowserParam(info.req.url, "chrome");
      if (origin === BROWSER_EXTENSION_ORIGIN && browser.ok) {
        done(true);
      } else if (origin === BROWSER_EXTENSION_ORIGIN && !browser.ok) {
        console.error(`[daemon] rejecting WS on chrome relay: ${browser.reason}`);
        done(false, 400, browser.reason);
      } else {
        console.error(
          `[daemon] rejecting WS connection from origin: ${origin || "(none)"}`,
        );
        done(false, 401, "unauthorized origin");
      }
    },
  });
  wss.on("listening", () => {
    wsStarted = true;
  });
  wss.on("error", (err) => {
    if (!wsStarted) {
      const code = (err as NodeJS.ErrnoException).code ?? "unknown";
      console.error(
        `[daemon] fatal: failed to bind ws://127.0.0.1:${extPort} (${code}: ${err.message}). Another browser-automation-mcp daemon is likely already running. Exiting.`,
      );
      process.exit(1);
    }
    console.error(`[daemon] WebSocketServer error: ${err.message}`);
  });
  wss.on("connection", (ws, req) => {
    const browser = parseBrowserParam(req.url, "chrome");
    onExtConnection(ws, browser.ok ? browser.key : CHROME_KEY);
  });
  // Holding the Chrome relay proves this is THE daemon (a rival exits on the
  // bind failure above), so only now take the lease handoff — before any
  // browser can connect and before any bridge can subscribe.
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  loadTakeoverHandoff();

  // Engine relay: only engine-role extensions dial it (`?browser=engine:<id>`),
  // and only a versioned daemon opens it — an old daemon never answers them,
  // and they can never displace the user's Chrome socket on the chrome relay.
  // Bind failure is non-fatal: the user's Chrome keeps working without it.
  const engineWss = new WebSocketServer({
    port: engineExtPort,
    host: "127.0.0.1",
    verifyClient: (info, done) => {
      const browser = parseBrowserParam(info.req.url, "engine");
      if (info.origin !== BROWSER_EXTENSION_ORIGIN) {
        console.error(
          `[daemon] rejecting engine WS from origin: ${info.origin || "(none)"}`,
        );
        done(false, 401, "unauthorized origin");
      } else if (!browser.ok) {
        console.error(`[daemon] rejecting engine WS: ${browser.reason}`);
        done(false, 400, browser.reason);
      } else done(true);
    },
  });
  engineWss.on("error", (err) => {
    console.error(
      `[daemon] engine relay ws://127.0.0.1:${engineExtPort} unavailable: ${err.message}`,
    );
    journal("engine_relay_error", { port: engineExtPort, error: err.message });
  });
  engineWss.on("connection", (ws, req) => {
    const browser = parseBrowserParam(req.url, "engine");
    if (!browser.ok) {
      ws.close(4003, browser.reason);
      return;
    }
    onExtConnection(ws, browser.key);
  });

  function loadTakeoverHandoff(): void {
    const nonce = process.env[TAKEOVER_NONCE_ENV];
    delete process.env[TAKEOVER_NONCE_ENV];
    // Always read (and so delete) the file: a cold start (no nonce) or a
    // different takeover's nonce loads nothing from it.
    const { leases: carried, browsers } = takeTakeoverHandoff(runtimeDir, nonce);
    // The browsers connected to the old daemon redial this one on their own
    // (the old relays closed under them). Until each does, a call for it
    // waits for that connection within its own deadline, as for a browser
    // that just dropped, rather than being refused in the takeover's gap.
    const bootedAt = Date.now();
    for (const key of browsers) {
      if (!isConnected(key)) lastExtDisconnect.set(key, { at: bootedAt, cause: "daemon takeover", code: 1012 });
    }
    let loaded = 0;
    for (const l of carried) {
      // The tab id must keep naming the same tab here: same browser index.
      if (!isBrowserKey(l.browser) || !browserIdx.adopt(l.browser, l.browserIndex)) continue;
      if (browserIdx.toGlobal(l.browser, l.localTabId) !== l.tabId) continue;
      leases.carry({
        tabId: l.tabId,
        sessionId: l.sessionId,
        agentLabel: l.agentLabel,
        claimedAt: l.claimedAt,
        reason: l.reason,
      });
      let set = unverifiedCarried.get(l.browser);
      if (!set) unverifiedCarried.set(l.browser, (set = new Set()));
      set.add(l.tabId);
      loaded++;
    }
    if (nonce) journal("lease_handoff_loaded", { offered: carried.length, loaded, browsers });
  }

  /** Drop carried leases whose tab this browser no longer has. */
  function verifyCarried(key: BrowserKey): void {
    const ids = unverifiedCarried.get(key);
    if (!ids?.size) return;
    sendExt({ kind: "tabs_query" }, undefined, key)
      .then((tabs) => {
        if (unverifiedCarried.get(key) !== ids) return;
        unverifiedCarried.delete(key);
        const live = new Set((tabs as TabInfo[]).map((t) => t.id));
        const gone = [...ids].filter((id) => !live.has(id));
        for (const id of gone) leases.dropTab(id);
        if (gone.length) journal("carried_leases_dropped", { browser: key, tabIds: gone });
      })
      .catch(() => {
        /* checked again on the next connect */
      });
  }

  function onExtConnection(ws: WebSocket, key: BrowserKey): void {
    // Chrome keeps the historical journal shape; engine sockets are tagged.
    const tag = key === CHROME_KEY ? {} : { browser: key };
    browserIdx.indexOf(key);
    const prior = extSockets.get(key);
    // A new socket must announce its own confirmation.
    engineConfirmed.delete(key);
    if (prior) {
      journal("ext_ws_replaced", tag);
      prior.close(4002, "replaced");
    }
    journal("ext_ws_open", tag);
    extSockets.set(key, ws);
    ws.on("error", (err) => {
      console.error(`[daemon] extension WS error (${key}): ${err.message}`);
      journal("ext_ws_error", { ...tag, error: err.message });
    });
    ws.on("message", (raw) => {
      handleExtMessage(key, ws, String(raw));
    });
    ws.on("close", (code, reason) => {
      const cause = `ws close ${code}${reason?.length ? ` (${reason.toString()})` : ""}`;
      journal("ext_ws_close", { ...tag, code, reason: reason?.toString() || "" });
      if (extSockets.get(key) === ws) {
        extSockets.delete(key);
        engineConfirmed.delete(key);
        lastExtDisconnect.set(key, { at: Date.now(), cause, code });
      }
    });
    rebroadcastIndicators(key);
    // An engine browser's tab list is its guard's, known once it confirms.
    if (key === CHROME_KEY) verifyCarried(key);
    // Calls that found this browser disconnected and waited for it go now.
    const waiters = socketWaiters.get(key);
    if (waiters) {
      socketWaiters.delete(key);
      for (const go of waiters) go();
    }
  }

  // Extension service workers are wiped on every reload; their per-tab Maps come back empty.
  // Daemon leases survive, so on each fresh WS connect we re-emit them so the extension can
  // rehydrate its tab-group colours and in-page indicator state. Per browser: only the
  // reconnecting browser's leases are re-sent to it.
  function rebroadcastIndicators(key: BrowserKey): void {
    for (const lease of leases.all()) {
      if (browserIdx.fromGlobal(lease.tabId).key !== key) continue;
      pushIndicator(lease.tabId, {
        state: "leased",
        agentLabel: lease.agentLabel,
      });
    }
  }

  // Extension messages the daemon does not recognise are journalled, not
  // silently dropped. Counted per browser + type; journalled on the 1st, 10th,
  // 100th, … so a chatty mismatch cannot flood the journal. Bounded map.
  const KNOWN_EXT_EVENTS = new Set([
    "hello",
    "ping",
    "tab_closed",
    "tab_created",
    "tab_updated",
    "popup_opened",
    "engine_confirmed",
    "user_hold",
  ]);
  const unknownExtCounts = new Map<string, number>();
  function journalUnknown(key: BrowserKey, type: string, sample: string): void {
    let slot = `${key}|${type}`;
    if (!unknownExtCounts.has(slot) && unknownExtCounts.size >= 64) slot = `${key}|(other)`;
    const n = (unknownExtCounts.get(slot) ?? 0) + 1;
    unknownExtCounts.set(slot, n);
    if (!/^10*$/.test(String(n))) return;
    journal("ext_unknown_message", {
      ...(key === CHROME_KEY ? {} : { browser: key }),
      type,
      count: n,
      sample: sample.slice(0, 200),
    });
  }

  function handleExtMessage(key: BrowserKey, ws: WebSocket, text: string): void {
    let msg: ExtMessage;
    try {
      msg = JSON.parse(text);
    } catch {
      journalUnknown(key, "(unparseable)", text);
      return;
    }
    if (!msg || typeof msg !== "object") {
      journalUnknown(key, "(not an object)", text);
      return;
    }
    if ("id" in msg && typeof (msg as ExtResponse).id === "string") {
      const response = msg as ExtResponse;
      const resolver = pendingExt.get(response.id);
      if (resolver) {
        pendingExt.delete(response.id);
        resolver(response);
      }
      return;
    }
    const type = (msg as { type?: unknown }).type;
    if (typeof type !== "string" || !KNOWN_EXT_EVENTS.has(type)) {
      journalUnknown(key, typeof type === "string" ? type.slice(0, 64) : "(no type)", text);
      return;
    }
    handleExtEvent(key, msg as ExtEvent, extSockets.get(key) === ws);
  }

  /** `current`: the message came on this browser's current socket (not a replaced one). */
  function handleExtEvent(key: BrowserKey, raw: ExtEvent, current: boolean): void {
    // Translate the browser's own tab ids into the global namespace first.
    const g = (id: TabId) => browserIdx.toGlobal(key, id);
    let ev: ExtEvent = raw;
    if (raw.type === "tab_created" || raw.type === "tab_updated")
      ev = { ...raw, tab: globalizeTab(browserIdx, key, raw.tab) };
    else if (raw.type === "tab_closed") ev = { ...raw, tabId: g(raw.tabId) };
    else if (raw.type === "popup_opened")
      ev = {
        ...raw,
        openerTabId: g(raw.openerTabId),
        tab: globalizeTab(browserIdx, key, raw.tab),
      };
    if (ev.type === "tab_created" || ev.type === "tab_updated") {
      tabsCache.set(ev.tab.id, ev.tab);
    } else if (ev.type === "tab_closed") {
      tabsCache.delete(ev.tabId);
      leases.dropTab(ev.tabId);
      envByTab.delete(ev.tabId);
    } else if (ev.type === "hello") {
      const realm = (ev as { realm?: unknown }).realm;
      journal("ext_hello", {
        ...(key === CHROME_KEY ? {} : { browser: key }),
        version: ev.version,
        swStartedAt: ev.swStartedAt,
        ...(typeof ev.engineConfirmed === "boolean" ? { engineConfirmed: ev.engineConfirmed } : {}),
        ...(typeof realm === "string" ? { realm: realm.slice(0, 64) } : {}),
      });
      // The extension states its confirmation in the hello itself; an older
      // extension omits the flag and announces with the event below.
      if (current && ev.engineConfirmed === true) markConfirmed(key, "hello");
    } else if (ev.type === "engine_confirmed") {
      // Only a host browser's extension confirms (chrome has no guard), and
      // only for the socket it is on: a replaced socket's late message must
      // not mark the new one.
      if (current) markConfirmed(key, "event");
    } else if (ev.type === "user_hold") {
      const requestId = typeof ev.requestId === "string" ? ev.requestId : "";
      if (ev.waiting === true && pendingExt.has(requestId)) userHolds.add(requestId);
      else userHolds.delete(requestId);
    } else if (ev.type === "popup_opened") {
      tabsCache.set(ev.tab.id, ev.tab);
      // Auto-lease the popup to the opener's session: the popup IS the
      // continuation of the agent's own action (its trusted click / the
      // page's window.open), so the agent should be able to act on it
      // without a manual browser_switch_tab hop. The indicator push then
      // triggers the extension's eager lease-attach on the popup.
      const opener = leases.get(ev.openerTabId);
      if (opener) {
        const claimed = leases.claim(
          ev.tab.id,
          opener.sessionId,
          opener.agentLabel,
          { reason: `popup opened by leased tab ${ev.openerTabId}` },
        );
        if (claimed.ok) {
          pushIndicator(ev.tab.id, {
            state: "leased",
            agentLabel: opener.agentLabel,
          });
        }
      }
    }
  }

  function pushIndicator(tabId: TabId, state: IndicatorState): void {
    // Stamp the host-configured brand label on every indicator push. The
    // extension uses this for the Chrome tab-group title (e.g. "Acme — Alice").
    // Caller-supplied tabGroupBrand wins so future callers can override per push.
    const decorated: IndicatorState = {
      tabGroupBrand: TAB_GROUP_BRAND,
      ...state,
    };
    void sendExt({ kind: "indicator_state", state: decorated }, tabId).catch(
      () => {},
    );
  }

  /**
   * Send a command to one browser. `tabId` is a GLOBAL tab id and picks the
   * browser; without one, `key` does (default chrome). The extension only ever
   * sees its own tab ids; results and env come back globalized.
   */
  function sendExt(
    command: ExtCommand,
    tabId?: TabId,
    keyOverride?: BrowserKey,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let key: BrowserKey = keyOverride ?? CHROME_KEY;
      let localTabId: TabId | undefined;
      if (tabId !== undefined) {
        const loc = browserIdx.fromGlobal(tabId);
        if (!loc.key) {
          reject(notAgentPage(tabId));
          return;
        }
        key = loc.key;
        localTabId = loc.localId;
      }
      let wire = command;
      // The local id this request names (the target tab, or the tab to close):
      // a refusal that quotes it is translated back to the agent's global id.
      let namedLocalId = localTabId;
      if (command.kind === "tabs_remove") {
        namedLocalId = browserIdx.fromGlobal(command.tabId).localId;
        wire = { ...command, tabId: namedLocalId };
      }
      // The call's deadline covers a wait for the browser to reconnect (if
      // any) and the extension's reply.
      const deadline = Date.now() + inferExtTimeout(command);
      const notConnected = (): Error => {
        // Fold in the last-known disconnect cause + age — "SW closed 4s ago"
        // reads very differently from "closed 2h ago" (dead extension).
        const last = lastExtDisconnect.get(key);
        const since = last
          ? ` (last disconnect: ${last.cause}, ${Math.round((Date.now() - last.at) / 1000)}s ago)`
          : "";
        const engine = key !== CHROME_KEY;
        const err: any = new Error(
          `${engine ? "engine browser" : "extension"} not connected${since}`,
        );
        err.kind = "extension_disconnected";
        err.tabId = tabId;
        err.recovery = engine ? ENGINE_DISCONNECT_RECOVERY_HINT : EXT_DISCONNECT_RECOVERY_HINT;
        err.hint = err.recovery;
        return err;
      };
      const open = (): WebSocket | undefined => {
        const s = extSockets.get(key);
        return s && s.readyState === WebSocket.OPEN ? s : undefined;
      };
      const current = open();
      if (current) {
        sendOn(current);
        return;
      }
      if (!reconnectExpected(key)) {
        reject(notConnected());
        return;
      }
      let waiters = socketWaiters.get(key);
      if (!waiters) socketWaiters.set(key, (waiters = new Set()));
      const set = waiters;
      const go = () => {
        clearTimeout(timer);
        const s = open();
        if (s) sendOn(s);
        else reject(notConnected());
      };
      const timer = setTimeout(() => {
        set.delete(go);
        if (!set.size && socketWaiters.get(key) === set) socketWaiters.delete(key);
        reject(notConnected());
      }, Math.max(1, deadline - Date.now()));
      set.add(go);

      function sendOn(sock: WebSocket): void {
        const id = randomBytes(8).toString("hex");
        const req: ExtRequest = { id, tabId: localTabId, command: wire };
        pendingExt.set(id, (m) => {
          userHolds.delete(id);
          // Environment passthrough: the extension stamps per-tab env state on
          // BOTH ok and error responses; park it for the enclosing bridge exec
          // to consume (handleBridgeLine) since `resolve(m.result)` drops the
          // envelope.
          if (m.env && tabId !== undefined)
            envByTab.set(tabId, globalizeEnv(browserIdx, key, m.env));
          if (m.ok) resolve(globalizeResult(browserIdx, key, command.kind, m.result));
          else {
            // A guard refusal names the browser's own tab id; the agent only
            // ever sees global ids.
            const text =
              m.code === "not_agent_page"
                ? globalizeRefusal(browserIdx, key, m.error, namedLocalId)
                : m.error;
            const err: any = new Error(text);
            // Refusal codes from an engine-role extension's guard (e.g.
            // not_agent_page, engine_unconfirmed) ride out as the error kind.
            if (m.code) err.kind = m.code;
            // Extension-side timeouts often mean a CDP attach is wedged; surface
            // the same recovery hint shape.
            if (/timeout/i.test(m.error)) {
              err.kind = "extension_timeout";
              err.tabId = tabId;
              err.hint = `extension call timed out (tabId ${tabId ?? "n/a"}); check that the tab is still alive and the extension is responsive`;
            }
            reject(err);
          }
        });
        setTimeout(() => {
          if (pendingExt.delete(id)) {
            const waitingOnUser = userHolds.delete(id);
            journal("ext_command_timeout", { kind: command.kind, tabId, ...(waitingOnUser ? { userHeld: true } : {}) });
            // The call is over: its input must not land when the user lets go.
            if (waitingOnUser && sock.readyState === WebSocket.OPEN) {
              const cancel: ExtCancelUserWait = { command: { kind: "cancel_user_wait", requestId: id } };
              try {
                sock.send(JSON.stringify(cancel));
              } catch {}
            }
            reject(extTimeoutError(tabId, waitingOnUser));
          }
        }, Math.max(1, deadline - Date.now()));
        sock.send(JSON.stringify(req));
      }
    });
  }

  // ─── bridge server (loopback TCP) ──────────────────────────────

  const tcp = createServer((socket) => {
    const client: BridgeClient = { socket, sessionId: "", buffer: "" };
    socket.setNoDelay(true);
    if (exiting) {
      // Arrived after the drain finished: nothing here will be answered.
      socket.end(JSON.stringify({ type: "daemon_closing" } satisfies DaemonClosing) + "\n");
      return;
    }
    bridgeClients.add(client);
    socket.on("error", (err) => {
      console.error(`[daemon] bridge socket error: ${err.message}`);
    });
    socket.on("data", (chunk) => {
      client.buffer += chunk.toString("utf8");
      let nl: number;
      while ((nl = client.buffer.indexOf("\n")) >= 0) {
        const line = client.buffer.slice(0, nl);
        client.buffer = client.buffer.slice(nl + 1);
        if (line.trim()) handleBridgeLine(client, line);
      }
    });
    socket.on("close", () => {
      bridgeClients.delete(client);
      // On the way out of a drain: these leases were handed on, not released.
      if (exiting) return;
      if (client.sessionId) {
        bySession.delete(client.sessionId);
        const released = leases.releaseAll(client.sessionId);
        for (const id of released) {
          pushIndicator(id, { state: "released" });
          envByTab.delete(id);
        }
        journal("bridge_close", {
          sessionId: client.sessionId,
          leasesReleased: released,
        });
        if (released.length) {
          console.error(
            `[daemon] released ${released.length} lease(s) from disconnected session ${client.sessionId}`,
          );
        }
        exitIfNoBridges();
      }
    });
  });

  /**
   * Last-bridge rule: when a subscribed bridge's socket closes and no
   * subscribed bridge socket is left, the daemon ends itself — the socket
   * close is the only signal (no timer). It is started detached from the
   * bridge that needed it (spawn.ts), so nothing else stops it.
   *  - Only a subscribed bridge socket counts. A connection that never
   *    subscribed (an endpoint probe, a bridge that has not subscribed yet)
   *    neither keeps the daemon alive nor ends it, so a fresh daemon that has
   *    had no subscriber yet never exits on a probe. Browser (relay) sockets
   *    never count.
   *  - A takeover drain (`shuttingDown`) owns its own exit (finishDrain, once
   *    nothing is in flight); this rule never cuts it short, and it ends the
   *    daemon even if every bridge has left meanwhile.
   *  - Endpoint files go, the listener closes and the process exits in the
   *    same tick, so a bridge either finds no endpoint and spawns a new
   *    daemon, or had already read it and loses its connection: in session it
   *    recovers through ensureDaemon; one still starting up has its subscribe
   *    fail (a narrow race with the last bridge leaving at that instant).
   * Known hole: a spawner that dies between spawning the daemon and
   * subscribing leaves an idle daemon nobody has subscribed to. It stays
   * until a later bridge subscribes and then leaves — reusable, not
   * stranded, since the next bridge finds and uses it.
   */
  function exitIfNoBridges(): void {
    if (shuttingDown || exiting) return;
    for (const c of bridgeClients) if (c.sessionId) return;
    exiting = true;
    journal("daemon_exit", { reason: "no bridges" });
    console.error("[daemon] last bridge disconnected; exiting");
    cleanup();
    tcp.close();
    wss.close();
    engineWss.close();
    for (const ws of extSockets.values()) ws.terminate();
    for (const c of bridgeClients) c.socket.destroy();
    process.exit(0);
  }

  async function handleBridgeLine(
    client: BridgeClient,
    line: string,
  ): Promise<void> {
    let req: BridgeRequest;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    // After the drain finished nothing more is read: whatever arrives now
    // never runs, which the daemon_closing line tells a v7 bridge.
    if (exiting) return;
    if (shuttingDown && req.type !== "subscribe" && req.type !== "shutdown") {
      // Refused before it runs, so a v7 bridge may safely send it again to
      // the daemon that replaces this one. Subscribe still answers, so a
      // bridge starting now finds a live daemon and never spawns a rival; a
      // second shutdown gets its own refusal (shutdown_in_progress).
      respond(client, {
        id: req.id,
        ok: false,
        error: DAEMON_DRAINING_MESSAGE,
        kind: DAEMON_DRAINING_KIND,
      });
      return;
    }
    inFlight++;
    try {
      await answerBridgeRequest(client, req);
    } finally {
      inFlight--;
      if (shuttingDown && inFlight === 0) void finishDrain();
    }
  }

  async function answerBridgeRequest(
    client: BridgeClient,
    req: BridgeRequest,
  ): Promise<void> {
    // Consume-once env passthrough for tab-targeted execs: whatever the
    // extension stamped for this tab rides out on this response and is
    // cleared (standing states are re-stamped extension-side every response,
    // so nothing sticky is lost by consuming).
    const takeEnv = (): TabEnvState | undefined => {
      if (req.type !== "exec") return undefined;
      const env = envByTab.get(req.tabId);
      if (env) envByTab.delete(req.tabId);
      return env;
    };
    // Acted tab identity for the automation-run surface member — read from the
    // daemon's existing tabsCache (kept current by tab_created/tab_updated
    // events), no extra extension round trip. Mirrors takeEnv's exec-only
    // scope: non-exec bridge ops carry no tab meta. The bridge derives the
    // surface `target` host from `url`.
    const tabMeta = (): { url: string; title: string } | undefined => {
      if (req.type !== "exec") return undefined;
      const t = tabsCache.get(req.tabId);
      if (!t) return undefined;
      return { url: t.url, title: t.title };
    };
    try {
      const result = await dispatch(client, req);
      const env = takeEnv();
      const tab = tabMeta();
      respond(client, {
        id: req.id,
        ok: true,
        result,
        ...(env ? { env } : {}),
        ...(tab ? { tab } : {}),
      });
    } catch (err: any) {
      // A lease_required rejection never reached the extension AND the caller
      // is not the tab's holder — delivering (and consuming) the parked env
      // here would leak the holder's events to a non-holder session.
      const env = err?.message === "lease_required" ? undefined : takeEnv();
      const tab = tabMeta();
      respond(client, {
        id: req.id,
        ok: false,
        error: err?.message ?? String(err),
        leasedBy: err?.leasedBy,
        since: err?.since,
        hint: err?.hint,
        recovery: err?.recovery,
        kind: err?.kind,
        ...(env ? { env } : {}),
        ...(tab ? { tab } : {}),
      });
    }
  }

  async function dispatch(
    client: BridgeClient,
    req: BridgeRequest,
  ): Promise<unknown> {
    switch (req.type) {
      case "subscribe": {
        if (req.token !== token) throw new Error("bad token");
        client.sessionId = req.sessionId;
        client.agentLabel = req.agentLabel;
        client.protocolVersion =
          typeof req.protocolVersion === "number" ? req.protocolVersion : undefined;
        client.hostBrowserId = isValidHostBrowserId(req.hostBrowserId) ? req.hostBrowserId : undefined;
        bySession.set(req.sessionId, client);
        // Leases carried over from the daemon this one replaced hold their
        // tabs again now that their session is back.
        for (const lease of leases.activate(req.sessionId))
          pushIndicator(lease.tabId, { state: "leased", agentLabel: lease.agentLabel });
        journal("bridge_subscribe", {
          sessionId: req.sessionId,
          agentLabel: req.agentLabel,
          ...(client.protocolVersion !== undefined
            ? { protocolVersion: client.protocolVersion }
            : {}),
          ...(client.hostBrowserId ? { hostBrowserId: client.hostBrowserId } : {}),
        });
        // Pre-version bridges ignore the extra fields; versioned bridges read
        // protocolVersion to decide whether to replace this daemon.
        return { ok: true, protocolVersion: DAEMON_PROTOCOL_VERSION, pid: process.pid };
      }
      case "shutdown": {
        // Only a subscribed, STRICTLY NEWER bridge may take this daemon down,
        // so an older bridge can never break a newer daemon, and two bridges
        // of the same version never fight.
        if (!client.sessionId) throw new Error("subscribe first");
        const theirs = client.protocolVersion ?? 0;
        if (theirs <= DAEMON_PROTOCOL_VERSION) {
          const e: any = new Error(
            `shutdown refused: requester protocol ${theirs} is not newer than daemon protocol ${DAEMON_PROTOCOL_VERSION}`,
          );
          e.kind = "shutdown_refused";
          throw e;
        }
        if (shuttingDown) {
          const e: any = new Error("daemon is already shutting down");
          e.kind = "shutdown_in_progress";
          throw e;
        }
        // Drain: keep the listener, endpoint files and both relays; calls in
        // flight (this one included) finish; new ones are refused
        // daemon_draining. The exit follows the last answer (finishDrain).
        // There is no overall time bound on purpose: every call in flight
        // already has its own deadline here — the per-command watchdog
        // (inferExtTimeout, covering the user-hold wait and a wait for a
        // browser to reconnect), the fetch timeout inside it, and
        // await_engine's clamp — so the drain ends within the longest of
        // those. The requester holds daemon.lock meanwhile.
        shuttingDown = true;
        takeoverNonce = isValidTakeoverNonce(req.takeoverNonce) ? req.takeoverNonce : undefined;
        journal("daemon_shutdown", {
          sessionId: client.sessionId,
          requesterVersion: theirs,
          reason: req.reason,
          inFlight: inFlight - 1,
        });
        return { ok: true, shuttingDown: true, draining: true };
      }
      case "browser_state": {
        const own = isValidHostBrowserId(client.hostBrowserId)
          ? engineKey(client.hostBrowserId)
          : undefined;
        return {
          chrome: isConnected(CHROME_KEY),
          engine: own ? isConnected(own) : false,
          engineReady: own ? isReady(own) : false,
        };
      }
      case "await_engine": {
        if (!isValidHostBrowserId(client.hostBrowserId))
          throw new Error("no engine browser for this session: subscribe with a host browser id first");
        // The bridge owns the limit; clamp so a bad value can neither spin
        // nor park a waiter for long.
        const ms = Math.min(Math.max(Number(req.timeoutMs) || 0, 1), 120_000);
        await awaitReady(engineKey(client.hostBrowserId), ms);
        return { ready: true };
      }
      case "list_tabs": {
        // Explicit browser → that browser only. No browser (pre-version
        // bridges, or a merged view) → every connected browser the session
        // may reach, tagged with `browser`. Old bridges reach only chrome.
        let keys: BrowserKey[];
        if (req.browser) {
          const r = resolveChoice(req.browser, client.hostBrowserId, isConnected);
          if (!r.ok) throw new Error(r.error);
          keys = [r.key];
        } else {
          keys = reachableKeys(client.hostBrowserId).filter(isConnected);
          if (keys.length === 0) keys = [CHROME_KEY]; // surfaces "not connected"
        }
        const lists = await Promise.allSettled(
          keys.map((k) =>
            sendExt({ kind: "tabs_query", query: req.query }, undefined, k),
          ),
        );
        if (lists.every((l) => l.status === "rejected"))
          throw (lists[0] as PromiseRejectedResult).reason;
        return lists
          .flatMap((l) => (l.status === "fulfilled" ? (l.value as TabInfo[]) : []))
          .map(annotateLease);
      }
      case "fetch": {
        // Lease-free privileged HTTP — no tabId, no debugger. Cookies attach
        // by origin (SW is first-party under <all_urls>), never carries env.
        return sendExt(
          { kind: "fetch", req: req.req },
          undefined,
          dataBrowserFor(client, req.browser, req.req.url),
        );
      }
      case "cookies": {
        // Lease-free cookie read by origin/domain (default store).
        return sendExt(
          { kind: "cookies", filter: req.filter },
          undefined,
          dataBrowserFor(client, req.browser, req.filter.url, req.filter.domain),
        );
      }
      case "open_tab": {
        const r = resolveChoice(req.browser, client.hostBrowserId, isConnected, {
          preferEngine: !!req.show,
        });
        if (!r.ok) throw new Error(r.error);
        const engine = r.key !== CHROME_KEY;
        if (engine && req.incognito)
          throw new Error(
            "the engine browser has no incognito mode — open the tab without incognito, or use browser:\"chrome\"",
          );
        const tab = (await sendExt(
          {
            kind: "tabs_create",
            url: req.url,
            // show on Chrome = today's foreground tab (active in its window).
            background: req.show ? false : req.background !== false,
            windowId: engine ? undefined : req.windowId,
            incognito: req.incognito,
            ...(engine && req.show ? { show: true } : {}),
          },
          undefined,
          r.key,
        )) as TabInfo & {
          navigated?: boolean;
          settledAt?: number;
          previousActiveTab: { id: TabId; title: string; url: string } | null;
        };
        tabsCache.set(tab.id, {
          id: tab.id,
          url: tab.url,
          title: tab.title,
          windowId: tab.windowId,
          active: tab.active,
          browser: kindOfKey(r.key),
        });
        leases.claim(tab.id, client.sessionId, client.agentLabel);
        pushIndicator(tab.id, {
          state: "leased",
          agentLabel: client.agentLabel,
        });
        return annotateLease(tab);
      }
      case "close_tab": {
        // The tab's own browser closes it (with its local id); the global id
        // alone would otherwise route the close to chrome.
        const key = assertReachable(client, req.tabId);
        // Another session's tab: refused exactly like switch_tab's claim,
        // unless force (the bridge requires a reason with it).
        const held = leases.get(req.tabId);
        if (held && held.sessionId !== client.sessionId && !req.force)
          throw tabLeasedError(req.tabId, held, "browser_close_tab", "close it anyway");
        await sendExt({ kind: "tabs_remove", tabId: req.tabId }, undefined, key);
        leases.dropTab(req.tabId);
        tabsCache.delete(req.tabId);
        return { closed: req.tabId };
      }
      case "switch_tab": {
        // Capture the user's currently-focused tab BEFORE the claim so the
        // agent can restore focus later if it has nudged the user's context.
        // Distinguish three cases explicitly so the agent can tell "no
        // foreground tab" from "couldn't ask the extension":
        //   - extension returned a tab → { id, title }
        //   - extension returned null  → null (no foreground tab)
        //   - lookup threw              → null + previousActiveTabError
        // Cosmetic capture must not fail the claim — that's an existing
        // invariant — but the error surfaces alongside the success result.
        const tabKey = assertReachable(client, req.tabId);
        let previousActiveTab: { id: TabId; title: string; url: string } | null = null;
        let previousActiveTabError: string | undefined;
        try {
          previousActiveTab =
            ((await sendExt({ kind: "get_focused_tab" }, undefined, tabKey)) as
              | { id: TabId; title: string; url: string }
              | null) ?? null;
        } catch (e: any) {
          previousActiveTabError = e?.message ?? "get_focused_tab failed";
        }
        const r = leases.claim(req.tabId, client.sessionId, client.agentLabel, {
          force: req.force,
          reason: req.reason,
        });
        if (!r.ok) throw tabLeasedError(req.tabId, r.held, "browser_switch_tab", "revoke");
        if (tabKey === CHROME_KEY) {
          pushIndicator(req.tabId, {
            state: "leased",
            agentLabel: client.agentLabel,
          });
        } else {
          // Engine browser: its guard decides which pages are this agent's,
          // so the claim stands only once the extension accepts the lease. A
          // refusal (not_agent_page, engine_unconfirmed, …) undoes the claim.
          try {
            await sendExt(
              {
                kind: "indicator_state",
                state: { tabGroupBrand: TAB_GROUP_BRAND, state: "leased", agentLabel: client.agentLabel },
              },
              req.tabId,
            );
          } catch (e) {
            leases.release(req.tabId, client.sessionId);
            if (r.previous) {
              leases.restore(r.previous);
              pushIndicator(req.tabId, { state: "leased", agentLabel: r.previous.agentLabel });
            } else {
              // Clears a lease the extension parked while unconfirmed.
              pushIndicator(req.tabId, { state: "released" });
              envByTab.delete(req.tabId);
            }
            throw e;
          }
        }
        return {
          claimed: req.tabId,
          previousActiveTab,
          ...(previousActiveTabError ? { previousActiveTabError } : {}),
        };
      }
      case "release_tab": {
        // Parked env dies with the lease: a future lease of the same tab must
        // not receive the previous agent's drained events (the extension
        // clears its side on the released indicator; this is the daemon twin).
        if (req.tabId === undefined) {
          const released = leases.releaseAll(client.sessionId);
          for (const id of released) {
            pushIndicator(id, { state: "released" });
            envByTab.delete(id);
          }
          return { released };
        }
        assertReachable(client, req.tabId);
        const ok = leases.release(req.tabId, client.sessionId);
        if (ok) {
          pushIndicator(req.tabId, { state: "released" });
          envByTab.delete(req.tabId);
        }
        return { released: ok ? [req.tabId] : [] };
      }
      case "exec": {
        assertReachable(client, req.tabId);
        const lease = leases.requireHolder(req.tabId, client.sessionId);
        if (!lease) {
          const held = leases.get(req.tabId);
          const e: any = new Error("lease_required");
          if (held) {
            e.leasedBy = held.agentLabel ?? held.sessionId;
            e.since = new Date(held.claimedAt).toISOString();
          }
          e.hint = `lease required for tab ${req.tabId}; call browser_switch_tab(tabId:${req.tabId}) before acting on it`;
          throw e;
        }
        return await sendExt(req.command, req.tabId);
      }
    }
  }

  /** Another session holds this tab: the one refusal claim and close share. */
  function tabLeasedError(tabId: TabId, held: Lease, tool: string, action: string): Error {
    const e: any = new Error("tab_leased");
    e.leasedBy = held.agentLabel ?? held.sessionId;
    e.since = new Date(held.claimedAt).toISOString();
    e.hint = `tab ${tabId} is leased by another session; call ${tool} again with force:true and reason:"…" to ${action}`;
    return e;
  }

  function notAgentPage(tabId: TabId): Error {
    const e: any = new Error(
      `tab ${tabId} is not one of this agent's pages — call browser_list_tabs and use a tab it lists`,
    );
    e.kind = "not_agent_page";
    return e;
  }

  /**
   * A session reaches only chrome and its own engine browser. A tab id from
   * another agent's engine browser (or an unknown browser index) is refused
   * before any lease or extension hop. Returns the tab's browser key.
   */
  function assertReachable(client: BridgeClient, tabId: TabId): BrowserKey {
    const { key } = browserIdx.fromGlobal(tabId);
    if (!key || !reachableKeys(client.hostBrowserId).includes(key))
      throw notAgentPage(tabId);
    return key;
  }

  /**
   * Which browser a lease-free fetch/cookie read goes to. A named browser
   * ("chrome"/"engine") is that browser, with no fallback: a caller that must
   * never read through the engine browser's profile can say so. Otherwise
   * the engine browser when this session holds a lease on an engine tab of
   * that host (that is the only way its cookies are reachable at all), else
   * the usual auto rule — chrome while connected, else this agent's engine
   * browser.
   */
  function dataBrowserFor(
    client: BridgeClient,
    choice: BrowserChoice | undefined,
    url?: string,
    domain?: string,
  ): BrowserKey {
    if (choice === "chrome" || choice === "engine") {
      const r = resolveChoice(choice, client.hostBrowserId, isConnected);
      if (!r.ok) throw new Error(r.error);
      return r.key;
    }
    if (!isValidHostBrowserId(client.hostBrowserId)) return CHROME_KEY;
    let host: string | undefined;
    try {
      host = url ? new URL(url).hostname : undefined;
    } catch {
      host = undefined;
    }
    for (const tabId of leases.heldBy(client.sessionId)) {
      const { key } = browserIdx.fromGlobal(tabId);
      if (!key || key === CHROME_KEY) continue;
      const cached = tabsCache.get(tabId);
      let tabHost = "";
      try {
        tabHost = cached ? new URL(cached.url).hostname : "";
      } catch {
        tabHost = "";
      }
      if (!tabHost) continue;
      if ((host && host === tabHost) || (domain && hostMatches(tabHost, domain)))
        return key;
    }
    const r = resolveChoice("auto", client.hostBrowserId, isConnected);
    return r.ok ? r.key : CHROME_KEY;
  }

  function annotateLease(t: TabInfo): TabInfo {
    const lease = leases.get(t.id);
    return lease
      ? {
          ...t,
          leasedBy: {
            sessionId: lease.sessionId,
            agentLabel: lease.agentLabel,
            since: lease.claimedAt,
          },
        }
      : t;
  }

  function respond(client: BridgeClient, msg: BridgeResponse): void {
    try {
      client.socket.write(JSON.stringify(msg) + "\n");
    } catch {
      /* socket gone */
    }
  }

  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const tcpPort = (tcp.address() as { port: number }).port;
  writeFileSync(join(runtimeDir, DAEMON_PORT_FILE), String(tcpPort));
  writeFileSync(join(runtimeDir, DAEMON_TOKEN_FILE), token, { mode: 0o600 });

  console.error(
    `[daemon] protocol ${DAEMON_PROTOCOL_VERSION}; bridges on tcp://127.0.0.1:${tcpPort}, Chrome extension on ws://127.0.0.1:${extPort}, engine browsers on ws://127.0.0.1:${engineExtPort} (origin-gated)`,
  );

  /**
   * The drain is over (nothing in flight). Order matters:
   *  1. Stop reading; write `daemon_closing` on every bridge socket and wait
   *     until it (and every answer before it) has left this process.
   *  2. Hand the leases on (nonce-tagged file), refresh the lock's timestamp
   *     for older bridges' age rule, and remove the endpoint files — all
   *     before any socket closes, so a bridge that reconnects on the close
   *     never finds this daemon's endpoint and waits on the requester's lock.
   *  3. Close the bridge listener and both relays (so the new daemon can bind
   *     them), then end every bridge socket — the requester's close is its
   *     signal to spawn the new daemon — and exit.
   * A crash or kill anywhere before step 2 writes no handoff: the new daemon
   * then starts with no leases, as before protocol 7.
   */
  async function finishDrain(): Promise<void> {
    if (exiting) return;
    exiting = true;
    const clients = [...bridgeClients];
    const bye = JSON.stringify({ type: "daemon_closing" } satisfies DaemonClosing) + "\n";
    await Promise.all(
      clients.map(
        (c) =>
          new Promise<void>((resolve) => {
            const done = () => resolve();
            c.socket.once("close", done);
            try {
              c.socket.write(bye, done);
            } catch {
              done();
            }
          }),
      ),
    );
    if (takeoverNonce) {
      const handoffLeases: HandoffLease[] = leases.allWithCarried().flatMap((l) => {
        const { key, localId } = browserIdx.fromGlobal(l.tabId);
        if (!key) return [];
        return [{ ...l, browser: key, browserIndex: browserIdx.indexOf(key), localTabId: localId }];
      });
      try {
        // Still connected now: the relays close only after this write.
        const browsers = [...extSockets.keys()].filter(isConnected);
        writeTakeoverHandoff(runtimeDir, takeoverNonce, { leases: handoffLeases, browsers });
        journal("lease_handoff_written", { leases: handoffLeases.length, browsers });
      } catch (err: any) {
        journal("lease_handoff_failed", { error: err?.message ?? String(err) });
      }
    }
    // The replacer (protocol 7+, it sent the nonce) holds daemon.lock.
    if (takeoverNonce) refreshDaemonLockTimestamp(runtimeDir);
    cleanup();
    journal("daemon_drained", { bridges: clients.length });
    tcp.close();
    wss.close();
    engineWss.close();
    for (const ws of extSockets.values()) ws.terminate();
    await Promise.all(
      [...bridgeClients].map(
        (c) =>
          new Promise<void>((resolve) => {
            if (c.socket.destroyed) return resolve();
            c.socket.once("close", () => resolve());
            c.socket.once("finish", () => resolve());
            c.socket.end();
          }),
      ),
    );
    process.exit(0);
  }

  function cleanup(): void {
    try {
      unlinkSync(join(runtimeDir, DAEMON_PORT_FILE));
    } catch {
      /* ignore */
    }
    try {
      unlinkSync(join(runtimeDir, DAEMON_TOKEN_FILE));
    } catch {
      /* ignore */
    }
  }
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
}
