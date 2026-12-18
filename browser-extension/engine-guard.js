/**
 * Host-browser guard (engine role only; inert in the user's Chrome).
 *
 * A host application that embeds this server may run its own browser (the
 * "engine" browser) and load a copy of this extension into it. Pages there
 * are shared between the user (who sees them in the host application's
 * viewer) and the agent, and the host keeps its own tabs there that the agent
 * must never see or touch. The host publishes the set of pages this agent may
 * use (CDP targetIds) — the "claimable set" — over HTTP (`claimablePath` in
 * host.json) and by push (`globalThis.__browserAutomationHost.update(...)`,
 * evaluated in the worker over CDP).
 *
 * FAIL CLOSED: at every worker start the guard is "unconfirmed" and refuses
 * every command that touches a tab, cookies, fetch or the network log until
 * the set is fetched; with the host unreachable it keeps refusing and retries
 * every 500 ms. A gate at the command dispatcher is not enough — event-driven
 * paths (debugger re-attach on detach / navigation, the popup net, the
 * network log) bypass it — so the chrome APIs that touch a tab are wrapped
 * too (`wrapChromeApis`).
 *
 * `host.json` (token, identity, ports, endpoints) is read at RUNTIME with
 * `cache:"no-store"` on every host call: anything imported statically can be
 * served stale from the worker script cache after a browser restart.
 *
 * Self-contained (no imports) so the node test suite can load it directly.
 */

export const ENGINE_UNCONFIRMED = "engine_unconfirmed";
export const NOT_AGENT_PAGE = "not_agent_page";
export const NOT_AGENT_ORIGIN = "not_agent_origin";
/** A wait on the user's held input was ended by the call's deadline (daemon cancel). */
export const USER_HELD = "user_held";

// Command kinds that dispatch input to the page or move it. On an engine page
// where the user holds a key, mouse button or touch, these wait for the
// release; everything else (snapshot, evaluate, lists, network, cookies,
// fetch, console, waits, clipboard read) never waits.
const INPUT_KINDS = new Set([
  "navigate",
  "navigate_back",
  "click",
  "click_xy",
  "draw",
  "type",
  "select_option",
  "hover",
  "scroll",
  "upload",
  "press_key",
  "drag",
  "drop",
]);

/** Does this extension command dispatch input to the page or move it? */
export function dispatchesInput(command) {
  if (!command || typeof command.kind !== "string") return false;
  if (command.kind === "clipboard") return command.op === "write";
  return INPUT_KINDS.has(command.kind);
}

/** An Error carrying a machine-readable refusal code (sent as `code`). */
export function guardError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const HOST_KEYS = ["token", "hostBrowserId", "baseUrl", "claimablePath", "pagesPath", "showPath"];

/** Validate a parsed host.json; throws a plain error naming what is missing. */
export function validateHostConfig(j) {
  if (!j || typeof j !== "object") throw new Error("host.json is not an object");
  for (const k of HOST_KEYS) {
    if (typeof j[k] !== "string" || !j[k]) throw new Error(`host.json has no ${k}`);
  }
  const relayPort = Number(j.relayPort);
  if (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535)
    throw new Error("host.json has no valid relayPort");
  if (!j.showPath.includes("{target_id}")) throw new Error("host.json showPath lacks {target_id}");
  return { ...j, relayPort, baseUrl: j.baseUrl.replace(/\/+$/, "") };
}

/**
 * Engine-role pop-up reporting. A pop-up from a held tab is reported (env
 * event on the opener + popup_opened to the daemon, which leases it) only once
 * it is claimable — at creation if the host already adopted it, else when the
 * guard's change hook adds it. A tab the host keeps for itself never becomes
 * claimable and so is never reported.
 *
 * @param {object} deps
 * @param {(tabId:number)=>boolean} deps.isClaimable  guard.tabAllowed
 * @param {(tabId:number)=>boolean} deps.isHeld       Is the opener leased to this agent?
 * @param {(openerTabId:number, tabId:number)=>void} deps.report
 */
export function createPopupTracker({ isClaimable, isHeld, report }) {
  const pending = new Map(); // popup tabId → opener tabId

  function settle(tabId) {
    const opener = pending.get(tabId);
    if (opener === undefined || !isClaimable(tabId)) return;
    pending.delete(tabId);
    if (isHeld(opener)) report(opener, tabId);
  }

  return {
    /** A tab was created. True when it is a held tab's pop-up still awaiting adoption. */
    created(tab) {
      if (tab?.id == null || tab.openerTabId == null || !isHeld(tab.openerTabId)) return false;
      pending.set(tab.id, tab.openerTabId);
      settle(tab.id);
      return pending.has(tab.id);
    },
    /** The guard's change hook: report pop-ups that just became claimable. */
    changed({ added = [], removed = [] }) {
      for (const tabId of removed) pending.delete(tabId);
      for (const tabId of added) settle(tabId);
    },
    forget: (tabId) => pending.delete(tabId),
  };
}

const READY_STATE_NAMES = ["connecting", "open", "closing", "closed"];

/**
 * Relay-socket diagnostics for the worker, read by the host over CDP through
 * `__browserAutomationHost.status().relay`. Bounded (counters plus the last
 * few records). Built to tell apart, after the fact:
 *   - a send dropped because the socket was not OPEN — per message type (a
 *     command reply counts as "response"), with the socket's state and its
 *     sequence number (`socketSeq`, one per connect attempt);
 *   - a second module evaluation — `realm` is unique per evaluation of the
 *     worker script (it also rides in `hello`, so the daemon journals it);
 *   - which socket was current when something was reported (`popups` ring:
 *     the guard's own explanation of why the tab was allowed, plus the
 *     socket state and sequence at report time).
 */
export function createRelayDiagnostics({ max = 5, now = () => Date.now(), realm = null } = {}) {
  const droppedByType = {};
  const lastDropped = [];
  const popups = [];
  const counts = { connects: 0, opens: 0, closes: 0, sent: 0, confirmAnnounced: 0 };
  const stateName = (rs) => (rs == null ? "none" : (READY_STATE_NAMES[rs] ?? String(rs)));
  const ring = (arr, entry) => {
    arr.push(entry);
    if (arr.length > max) arr.shift();
  };
  return {
    /** A new socket is being dialled; returns its sequence number. */
    connecting() {
      return ++counts.connects;
    },
    sent() {
      counts.sent++;
    },
    /** A send found the socket not OPEN (`readyState` undefined = no socket). */
    dropped(msg, readyState, socketSeq) {
      const type = typeof msg?.type === "string" ? msg.type.slice(0, 40) : msg?.id ? "response" : "unknown";
      droppedByType[type] = (droppedByType[type] ?? 0) + 1;
      ring(lastDropped, { type, readyState: stateName(readyState), socketSeq: socketSeq ?? null, at: now() });
    },
    opened() {
      counts.opens++;
    },
    closed() {
      counts.closes++;
    },
    confirmAnnounced() {
      counts.confirmAnnounced++;
    },
    /** A pop-up was reported: `why` is the guard's explainTab(tabId). */
    popupReported({ openerTabId, tabId, why, readyState, socketSeq }) {
      ring(popups, { at: now(), openerTabId, tabId, why, readyState: stateName(readyState), socketSeq: socketSeq ?? null });
    },
    /** `readyState`/`socketSeq`: the live socket's (undefined = no socket). */
    status: (readyState, socketSeq) => ({
      realm,
      socket: stateName(readyState),
      socketSeq: socketSeq ?? null,
      ...counts,
      sendsDropped: { ...droppedByType },
      lastDropped: lastDropped.map((d) => ({ ...d })),
      popups: popups.map((p) => ({ ...p })),
    }),
  };
}

/**
 * @param {object} deps
 * @param {object|null} deps.role       The role object ({role:"engine"}) or {}/null.
 * @param {object} deps.chromeApi       `chrome` (or a test double): debugger.getTargets is required.
 * @param {Function} deps.fetchFn       fetch implementation.
 * @param {string} deps.hostUrl         URL of host.json (chrome.runtime.getURL("host.json")).
 * @param {number} [deps.retryMs=500]
 * @param {Function} [deps.setTimer]    setTimeout-compatible.
 * @param {Function} [deps.clearTimer]  clearTimeout-compatible.
 * @param {() => number} [deps.now]     Clock for waitedForUserMs.
 */
export function createEngineGuard({
  role,
  chromeApi,
  fetchFn,
  hostUrl,
  retryMs = 500,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => Date.now(),
}) {
  const active = !!role && role.role === "engine";
  let state = active ? "unconfirmed" : "off";
  let reason = "the host application has not been asked yet";
  let claimable = new Set(); // CDP targetIds
  let ownerInput = new Map(); // targetId → user input seq (from the host's viewer)
  // targetIds where the user holds a key, mouse button or touch NOW. State,
  // not events: replaced whole from every payload, so a missed push is caught
  // up by the next one and no waiter can hang on a release already reported.
  let ownerHeld = new Set();
  // Input commands waiting for the user to let go: {tabId, requestId, started, resolve, reject}.
  const holdWaiters = new Set();
  let tabToTarget = new Map(); // tabId → targetId (page targets)
  let allowedTabs = new Set(); // tabIds whose target is claimable
  let retryTimer = null;
  let fetchAttempts = 0;
  let confirmedAt = null;
  // The confirm hooks run once per worker life, after the first apply that
  // gets past its remap attempt — whichever apply that is. Deliberately NOT
  // derived from `state`: `state` flips before the remap await, so keying
  // the hooks off it let a remap that threw (or a concurrent apply that saw
  // the flipped state) skip them for good while isConfirmed() was already
  // true — the daemon then never heard `engine_confirmed`.
  let confirmHooksRan = false;
  // Payload order: the host stamps every payload (fetched or pushed) with its
  // browser `launch` and a `seq` that only grows within it. Payloads carry no
  // order otherwise, so a fetch answer that arrives after a newer push must
  // not undo it. null = nothing ordered applied yet.
  let lastLaunch = null;
  let lastSeq = null;
  // Change hooks run one diff at a time, in swap order.
  let hookChain = Promise.resolve();
  const changeHooks = [];
  const confirmHooks = [];

  // Diagnostics, read by the host over CDP through status(): small and
  // bounded (counters plus the last few errors).
  const RECENT_MAX = 5;
  const diag = {
    applies: { fetch: 0, push: 0 },
    staleSkipped: 0,
    applyFailures: 0,
    remapFailures: 0,
    confirmHookRuns: 0,
    hookFailures: 0,
    recentErrors: [], // [{at, where, error}], newest last
  };
  function noteError(where, e) {
    diag.recentErrors.push({ at: Date.now(), where, error: String(e?.message ?? e).slice(0, 300) });
    if (diag.recentErrors.length > RECENT_MAX) diag.recentErrors.shift();
  }

  function unconfirmedError(what) {
    return guardError(
      ENGINE_UNCONFIRMED,
      `Refused ${what}: the host application has not yet confirmed which pages you may use in its browser (${reason}). Retry in a moment; if this keeps happening the host application may be down — ask the user to check it.`,
    );
  }

  function notAgentPageError(tabId) {
    return guardError(
      NOT_AGENT_PAGE,
      `Tab ${tabId ?? "(none)"} is not one of your pages in the engine browser. Call browser_list_tabs to see the pages you can use, or open one with browser_open_tab.`,
    );
  }

  /** host.json, read fresh (no-store) on every call. */
  async function readHost() {
    const r = await fetchFn(hostUrl, { cache: "no-store" });
    return validateHostConfig(await r.json());
  }

  /**
   * Authenticated call to the host. `pathKey` names a host.json path
   * (claimablePath | pagesPath | showPath); `{target_id}` is substituted.
   * Throws with the host's own message on non-2xx.
   */
  async function hostFetch(pathKey, init = {}, params = {}) {
    if (!active) throw new Error("no host browser configured");
    const host = await readHost();
    let path = host[pathKey];
    for (const [k, v] of Object.entries(params)) path = path.replace(`{${k}}`, encodeURIComponent(v));
    const r = await fetchFn(`${host.baseUrl}${path}`, {
      ...init,
      cache: "no-store",
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${host.token}` },
    });
    if (!r.ok) {
      let detail = "";
      try {
        detail = (await r.text()).slice(0, 300);
      } catch {}
      throw new Error(`the host application answered ${r.status}${detail ? `: ${detail}` : ""}`);
    }
    return r;
  }

  /**
   * A tab is allowed only while its mapped target is in the CURRENT set.
   * `allowedTabs` alone lags: apply() replaces `claimable` before its remap
   * await, so during that await (or after a failed remap) a revoked page
   * would still read as allowed.
   */
  function isAllowed(tabId) {
    return allowedTabs.has(tabId) && claimable.has(tabToTarget.get(tabId));
  }

  /** Why a tab is or is not allowed — for diagnostics (status rings), never a decision. */
  function explainTab(tabId) {
    const targetId = tabToTarget.get(tabId);
    return {
      tabId,
      active,
      state,
      targetId: targetId ?? null,
      targetClaimable: targetId != null && claimable.has(targetId),
      inAllowedTabs: allowedTabs.has(tabId),
      allowed: !active || (state === "confirmed" && isAllowed(tabId)),
    };
  }

  /**
   * The ONE place `allowedTabs` changes. Every swap reports its own diff to
   * the change hooks (queued, in order), so a revocation or adoption that a
   * re-map from assertTab / tabOfTarget absorbs is never lost.
   */
  function swapAllowed(after) {
    const before = allowedTabs;
    allowedTabs = after;
    const diff = {
      added: [...after].filter((t) => !before.has(t)),
      removed: [...before].filter((t) => !after.has(t)),
    };
    if (!diff.added.length && !diff.removed.length) return { diff, reported: hookChain };
    hookChain = hookChain.then(async () => {
      for (const fn of changeHooks) await safe(fn, diff, "hook:change");
    });
    return { diff, reported: hookChain };
  }

  async function remap() {
    let targets;
    try {
      targets = await chromeApi.debugger.getTargets();
    } catch (e) {
      diag.remapFailures++;
      noteError("remap", e);
      throw e;
    }
    const nextTabToTarget = new Map();
    for (const t of targets ?? []) {
      if (t.type === "page" && t.tabId != null) nextTabToTarget.set(t.tabId, t.id);
    }
    const after = new Set();
    for (const [tabId, tid] of nextTabToTarget) if (claimable.has(tid)) after.add(tabId);
    tabToTarget = nextTabToTarget;
    const { diff, reported } = swapAllowed(after);
    settleHoldWaiters();
    return { diff, reported };
  }

  /** Is this payload older than the newest applied one (same launch, lower seq)? */
  function isStale(payload) {
    const seq = payload?.seq;
    if (!Number.isInteger(seq)) return false; // a host that sends no order
    const launch = typeof payload?.launch === "string" ? payload.launch : null;
    if (lastSeq != null && launch === lastLaunch && seq <= lastSeq) return true;
    lastLaunch = launch;
    lastSeq = seq;
    return false;
  }

  async function apply(payload, source) {
    diag.applies[source] = (diag.applies[source] ?? 0) + 1;
    try {
      return await applyInner(payload, source);
    } catch (e) {
      diag.applyFailures++;
      noteError(`apply:${source}`, e);
      throw e;
    }
  }

  async function applyInner(payload, source) {
    // Checked and recorded synchronously, before any await, so concurrent
    // applies are ordered by their payloads, not by which finishes first.
    // An equal seq is the same state: ignored.
    if (isStale(payload)) {
      diag.staleSkipped++;
      return { state, size: claimable.size, stale: true, added: [], removed: [] };
    }
    const targets = Array.isArray(payload?.targets) ? payload.targets : [];
    claimable = new Set(targets.filter((t) => typeof t === "string"));
    const oi = payload?.owner_input && typeof payload.owner_input === "object" ? payload.owner_input : {};
    const nextOwner = new Map();
    for (const [tid, seq] of Object.entries(oi)) {
      if (Number.isFinite(seq)) nextOwner.set(tid, seq);
    }
    ownerInput = nextOwner;
    const held = Array.isArray(payload?.owner_held) ? payload.owner_held : [];
    ownerHeld = new Set(held.filter((t) => typeof t === "string"));
    state = "confirmed";
    reason = "";
    if (confirmedAt == null) confirmedAt = Date.now();
    // A revocation is known from the set and the mapping already held: drop
    // and report it now, not after a re-map that may be slow or never come.
    const kept = new Set([...allowedTabs].filter((t) => claimable.has(tabToTarget.get(t))));
    const revoked = swapAllowed(kept);
    settleHoldWaiters();
    // The set is known whatever the tab mapping does: a failed remap leaves
    // the old mapping (assertTab re-maps on a miss) and never holds back the
    // confirm hooks.
    let mapped = { diff: { added: [], removed: [] }, reported: hookChain };
    try {
      mapped = await remap();
    } catch {
      /* counted in remap() */
    }
    if (!confirmHooksRan) {
      confirmHooksRan = true;
      diag.confirmHookRuns++;
      for (const fn of confirmHooks) await safe(fn, source, "hook:confirm");
    }
    await mapped.reported;
    return {
      state,
      size: claimable.size,
      added: mapped.diff.added,
      removed: [...revoked.diff.removed, ...mapped.diff.removed],
    };
  }

  async function safe(fn, arg, where) {
    try {
      await fn(arg);
    } catch (e) {
      diag.hookFailures++;
      noteError(where, e);
      console.error("[engine-guard] hook failed:", e?.message ?? e);
    }
  }

  /** Fetch the claimable set. Until confirmed, failure retries every retryMs. */
  async function refresh() {
    if (!active) return undefined;
    if (retryTimer) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
    fetchAttempts++;
    try {
      const r = await hostFetch("claimablePath");
      return await apply(await r.json(), "fetch");
    } catch (e) {
      if (state !== "confirmed") {
        reason = `the host application is not reachable: ${e?.message ?? e}`;
        retryTimer = setTimer(() => refresh(), retryMs); // refresh never rejects
      } else {
        // Confirmed, but the host no longer answers: the held set can no
        // longer be trusted to report a release.
        abortHoldWaits(`the host application is not reachable: ${e?.message ?? e}`);
      }
      return undefined;
    }
  }

  // ─── waiting on the user's held input ─────────────────────────────

  function userHolding(tabId) {
    const targetId = tabToTarget.get(tabId);
    return targetId != null && ownerHeld.has(targetId);
  }

  function endHoldWaiter(w, err) {
    if (!holdWaiters.delete(w)) return;
    if (err) w.reject(err);
    else w.resolve(Math.max(0, Math.round(now() - w.started)));
  }

  /** After every payload: a tab that left the set ends its waiter; a released one proceeds. */
  function settleHoldWaiters() {
    for (const w of [...holdWaiters]) {
      if (!isAllowed(w.tabId)) endHoldWaiter(w, notAgentPageError(w.tabId));
      else if (!userHolding(w.tabId)) endHoldWaiter(w);
    }
  }

  /**
   * Resolve once the user is not holding input on this tab: at once (null) when
   * not held, else with the ms waited when a later payload no longer lists it.
   * No timer and no polling — only a payload, a tab leaving the set, losing
   * the feed or a cancel (the call's deadline) ends the wait. `onWait` runs
   * once, synchronously, when the wait begins.
   * @param {number} tabId
   * @param {{requestId?: string, onWait?: () => void}} [opts]
   * @returns {Promise<number|null>}
   */
  function waitForUserRelease(tabId, { requestId, onWait } = {}) {
    if (!active || tabId == null || !userHolding(tabId)) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      holdWaiters.add({ tabId, requestId, started: now(), resolve, reject });
      onWait?.();
    });
  }

  /** The feed that reports the held set is gone: end every waiter without acting. */
  function abortHoldWaits(why) {
    for (const w of [...holdWaiters])
      endHoldWaiter(
        w,
        guardError(
          ENGINE_UNCONFIRMED,
          `Refused input on tab ${w.tabId}: lost the feed that reports when the user lets go of the page (${why}), so nothing was done. Retry in a moment; if this keeps happening the host application may be down — ask the user to check it.`,
        ),
      );
  }

  /** The call's deadline passed while waiting: end that waiter without acting. */
  function cancelHoldWait(requestId) {
    for (const w of [...holdWaiters])
      if (w.requestId === requestId)
        endHoldWaiter(w, guardError(USER_HELD, "the call's deadline passed while the user held input; nothing was done"));
  }

  function assertConfirmed(what) {
    if (!active) return;
    if (state !== "confirmed") throw unconfirmedError(what);
  }

  async function assertTab(tabId, what) {
    if (!active) return;
    assertConfirmed(what);
    if (tabId != null && isAllowed(tabId)) return;
    // A page the host just opened may not be mapped yet: re-read targets once.
    if (tabId != null) {
      await remap();
      if (isAllowed(tabId)) return;
    }
    throw notAgentPageError(tabId);
  }

  /**
   * Wrap the chrome APIs that touch a tab, so event-driven paths that never
   * pass the dispatcher (debugger re-attach, popup net, indicator injection)
   * are refused too. Promise form; a trailing callback still works.
   */
  function wrapChromeApis(api = chromeApi) {
    const wrapped = {};
    if (!active) return wrapped;
    const wrap = (ns, name, check) => {
      try {
        const orig = ns[name].bind(ns);
        ns[name] = (...args) => {
          const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
          const p = Promise.resolve()
            .then(() => check(...args))
            .then(() => orig(...args));
          if (cb) {
            p.catch((e) => console.error(`[engine-guard] refused ${name}:`, e?.message ?? e));
            return undefined;
          }
          return p;
        };
        wrapped[name] = true;
      } catch (e) {
        wrapped[name] = `failed: ${e?.message ?? e}`;
      }
    };
    wrap(api.debugger, "attach", (target) => assertTab(target?.tabId, "debugger.attach"));
    wrap(api.scripting, "executeScript", (inj) =>
      assertTab(inj?.target?.tabId, "scripting.executeScript"),
    );
    wrap(api.cookies, "getAll", () => assertConfirmed("cookies.getAll"));
    wrap(api.tabs, "update", (tabId) =>
      assertTab(typeof tabId === "number" ? tabId : null, "tabs.update"),
    );
    wrap(api.tabs, "remove", async (ids) => {
      for (const id of Array.isArray(ids) ? ids : [ids]) await assertTab(id, "tabs.remove");
    });
    return wrapped;
  }

  /** Wait until a target the host just opened is claimable and mapped to a tab. */
  async function tabOfTarget(targetId, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let refreshed = false;
    for (;;) {
      if (!claimable.has(targetId) && !refreshed) {
        refreshed = true;
        await refresh();
      }
      await remap();
      for (const [tabId, tid] of tabToTarget) {
        if (tid === targetId && isAllowed(tabId)) return tabId;
      }
      if (Date.now() > deadline)
        throw new Error(
          "the host application opened the page but it did not become available to you in time; call browser_list_tabs to look for it",
        );
      await new Promise((r) => setTimer(r, 100));
      if (!claimable.has(targetId)) refreshed = false;
    }
  }

  return {
    active,
    role,
    start: () => (active ? refresh() : undefined),
    refresh,
    update: (payload) => apply(payload, "push"),
    readHost,
    hostFetch,
    assertConfirmed,
    assertTab,
    isConfirmed: () => !active || state === "confirmed",
    tabAllowed: (tabId) => !active || (state === "confirmed" && isAllowed(tabId)),
    allowedTabIds: () => [...allowedTabs].filter(isAllowed),
    explainTab,
    targetOf: (tabId) => tabToTarget.get(tabId),
    ownerSeq: (tabId) => ownerInput.get(tabToTarget.get(tabId)) ?? 0,
    forgetTab: (tabId) => {
      allowedTabs.delete(tabId);
      tabToTarget.delete(tabId);
      for (const w of [...holdWaiters]) if (w.tabId === tabId) endHoldWaiter(w, notAgentPageError(tabId));
    },
    userHolding: (tabId) => active && userHolding(tabId),
    waitForUserRelease,
    abortHoldWaits,
    cancelHoldWait,
    tabOfTarget,
    wrapChromeApis,
    onChange: (fn) => changeHooks.push(fn),
    onConfirm: (fn) => confirmHooks.push(fn),
    status: () => ({
      role: active ? "engine" : "off",
      state,
      reason,
      claimable: claimable.size,
      // Bounded: the first few claimable targets and each allowed tab's target.
      claimableTargets: [...claimable].slice(0, 20),
      allowedTabs: [...allowedTabs],
      allowedTargets: Object.fromEntries([...allowedTabs].slice(0, 20).map((t) => [t, tabToTarget.get(t) ?? null])),
      fetchAttempts,
      confirmedAt,
      ...(lastSeq != null ? { launch: lastLaunch, seq: lastSeq } : {}),
      diagnostics: {
        applies: { ...diag.applies },
        staleSkipped: diag.staleSkipped,
        applyFailures: diag.applyFailures,
        remapFailures: diag.remapFailures,
        confirmHookRuns: diag.confirmHookRuns,
        hookFailures: diag.hookFailures,
        recentErrors: diag.recentErrors.map((e) => ({ ...e })),
      },
    }),
  };
}
