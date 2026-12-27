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
 * the set is fetched; with the host unreachable it keeps refusing, and
 * fetches again on the next signal (relay socket open, keep-alive alarm, a
 * command needing the set) or applies the host's next push — no retry
 * timer. A torn copy (see resolveStartup) is "refused" for good. A gate at the command dispatcher is not enough — event-driven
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

// ─── shared focus on pages the user is viewing ────────────────────
//
// On a page in `owner_viewing` the user types through the host's viewer into
// the page's real focus. An agent input action there never moves where that
// typing goes and never overwrites text the user typed (helpers.js keeps the
// page-side state; background.js wires the actions). These are its outcomes.
/** The action's target is the field the user is typing in. */
export const USER_TYPING_HERE = "user_typing_here";
/** A replace on a field holding text the user typed that the agent was not shown. */
export const USER_TEXT_UNSEEN = "user_text_unseen";
/** The page did not take the agent's text while the user's focus was kept. */
export const NOT_TAKEN = "not_taken";
/** Typing into an embedded cross-origin frame while the user has focus elsewhere. */
export const USER_TYPING_ELSEWHERE = "user_typing_elsewhere";

export const SHARED_FOCUS_MESSAGES = {
  [USER_TYPING_HERE]: "The user is typing in this field; use another field or ask them.",
  [USER_TEXT_UNSEEN]:
    "This field holds text the user may have typed, and you have not been shown all of it as it is now. Read it whole, in one result, before replacing it: call browser_snapshot with {scope}, and a larger maxChars if it is cut. Or use append:true to add to it. That is the only way, unless the user clears it, when the field is too long for any snapshot, or when this refusal comes back after one result showed it whole: some of its text is then hidden on the page.",
  [NOT_TAKEN]:
    "The page did not take the text while the user was using another field. Take a snapshot to see the field, then type again (trusted:true if the page ignores ordinary typing), or ask the user.",
  [USER_TYPING_ELSEWHERE]:
    "The user is typing elsewhere on this page, and this field is inside an embedded frame that cannot be typed into without taking their typing; use a field outside the frame or ask the user.",
};

/**
 * The refusal or failure for a shared-focus outcome kind. `ref` names the
 * whole field, which the ref the agent typed into may be only a part of.
 */
export function sharedFocusError(kind, ref) {
  const scope = ref
    ? `scope:"${ref}"${ref.includes(":") ? " and includeCrossOriginFrames:true" : ""}`
    : "scope set to its ref";
  return guardError(
    kind,
    (SHARED_FOCUS_MESSAGES[kind] ?? String(kind)).replace("{scope}", scope),
  );
}

/**
 * Did the page take typed text? Read back after the action and its settle, on
 * a viewed page where the user's focus was restored around it. Masks and
 * formatting are allowed (the value need not equal the text), but non-empty
 * text must have changed the field and must not have left it empty.
 * @param {{before: string, after: string|null, text: string, append?: boolean}} r
 *   `after` null = the field could not be read back.
 */
export function textTaken({ before, after, text, append }) {
  if (!text) return true;
  if (typeof after !== "string") return false;
  if (after.includes(text)) return true;
  if (!append && after === text) return true;
  return after !== before && after.trim() !== "";
}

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
  // Optional (an older host has none): where the held/busy report goes.
  if (j.heldPath !== undefined && (typeof j.heldPath !== "string" || !j.heldPath))
    throw new Error("host.json heldPath is not a path");
  return { ...j, relayPort, baseUrl: j.baseUrl.replace(/\/+$/, "") };
}

// ─── startup: which role this copy serves, or a refusal ────────────

/**
 * Decide at worker start what this copy is. Only a host writes `host.json`,
 * and it writes it before loading its copy, so:
 *   - role engine + a valid host.json → serve the host's browser;
 *   - role engine, host.json missing or unreadable → a torn copy: refuse;
 *   - no engine role, host.json present → a torn or stub copy in the host's
 *     browser: refuse — it must never connect as the user's Chrome;
 *   - no engine role, no host.json → the user's Chrome, as always.
 * Read once, with no-store. Never throws.
 *
 * @returns {Promise<{mode:"chrome"} | {mode:"engine", host:object} | {mode:"refused", reason:string}>}
 */
export async function resolveStartup({ engineRole, fetchFn, hostUrl }) {
  let res = null;
  let failure = null;
  try {
    res = await fetchFn(hostUrl, { cache: "no-store" });
  } catch (e) {
    failure = e;
  }
  const present = !!res && res.ok;
  if (!engineRole) {
    if (!present) return { mode: "chrome" };
    return {
      mode: "refused",
      reason:
        "this copy has a host.json but its role file does not say engine, so it is a torn or stub copy of a host's extension; it will not connect as the user's Chrome. The host must write the role file and reload its copy.",
    };
  }
  if (!present) {
    const why = failure ? String(failure?.message ?? failure) : `HTTP ${res?.status ?? "?"}`;
    return {
      mode: "refused",
      reason: `this copy's role is engine but its host.json is missing or unreadable (${why}); it will not connect. The host must write host.json before loading its copy.`,
    };
  }
  try {
    return { mode: "engine", host: validateHostConfig(await res.json()) };
  } catch (e) {
    return {
      mode: "refused",
      reason: `this copy's role is engine but its host.json is unreadable (${e?.message ?? e}); it will not connect. The host must write a complete host.json before loading its copy.`,
    };
  }
}

// ─── held/busy report to the host (engine role) ────────────────────

/**
 * Tells the host which of its pages this extension's agents hold leases on
 * and which one an action is running on now. `post(body)` POSTs to heldPath
 * and resolves when it completes (rejects on failure).
 *
 * One POST at a time: a change while one is in flight is sent, as the latest
 * state, when it completes — bursts coalesce with no timer. A failed POST is
 * not retried by itself; the next change sends the then-current state. A
 * state equal to the last one sent is not sent again.
 *
 * `seq` rises per report within a launch and also across worker restarts in
 * the same browser launch (the host drops a non-increasing seq), so it is
 * taken from the clock: max(previous + 1, now()).
 *
 * @param {object} deps
 * @param {(body:object)=>Promise<unknown>} deps.post
 * @param {() => number} [deps.now]
 */
export function createHeldReporter({ post, now = () => Date.now() }) {
  let latest = null; // {launch, held, busy}
  let sentKey = null; // key of the last state the host received
  let inFlight = false;
  let lastSeq = 0;
  const keyOf = (s) => JSON.stringify([s.launch, s.held, s.busy]);

  function pump() {
    if (inFlight || !latest || latest.launch == null) return;
    const state = latest;
    const key = keyOf(state);
    if (key === sentKey) return;
    lastSeq = Math.max(lastSeq + 1, Math.floor(now()));
    inFlight = true;
    let ok = false;
    let sending;
    try {
      sending = Promise.resolve(post({ launch: state.launch, seq: lastSeq, held: state.held, busy: state.busy }));
    } catch (e) {
      sending = Promise.reject(e);
    }
    sending
      .then(
        () => {
          ok = true;
          sentKey = key;
        },
        (e) => console.error("[engine-guard] held report failed:", e?.message ?? e),
      )
      .finally(() => {
        inFlight = false;
        // Sent: send whatever changed meanwhile. Failed: only a change since
        // this POST started sends again (never the same state in a loop).
        if (ok || keyOf(latest) !== key) pump();
      });
  }

  return {
    /** The current state; sends it if it differs from what the host has. */
    update({ launch, held, busy }) {
      const next = { launch: launch ?? null, held: [...new Set(held)].sort(), busy: busy ?? null };
      // Only a change sends: an unchanged state after a failed POST waits
      // for the next real change.
      if (latest && keyOf(next) === keyOf(latest)) return;
      latest = next;
      pump();
    },
    status: () => ({ seq: lastSeq || null, inFlight }),
  };
}

/**
 * Engine-role pop-up reporting. A tab is a pop-up only when the host says so:
 * its target is in the payload's `opened_from` ({target: opener target}),
 * which the host sets for a window it adopted whose opener page is claimable
 * too. Chrome's own `openerTabId` is not used: Chrome sets it to the active
 * tab on a page the host opens for the agent, so a second agent page would
 * read as a pop-up of the first. A pop-up whose opener this agent holds is
 * reported (env event on the opener + popup_opened to the daemon, which
 * leases it) once, when it is claimable and mapped to a tab — at creation if
 * it already is, else when the guard's change hook adds it. A tab the host
 * keeps for itself never becomes claimable and so is never reported.
 *
 * @param {object} deps
 * @param {(tabId:number)=>boolean} deps.isClaimable  guard.tabAllowed
 * @param {(tabId:number)=>boolean} deps.isHeld       Is the opener leased to this agent?
 * @param {(tabId:number)=>number|null} deps.openerOf guard.openerTabOf (from `opened_from`)
 * @param {(openerTabId:number, tabId:number)=>void} deps.report
 */
export function createPopupTracker({ isClaimable, isHeld, openerOf, report }) {
  const reported = new Set(); // tabIds already reported, until the tab closes

  function consider(tabId) {
    if (tabId == null || reported.has(tabId) || !isClaimable(tabId)) return;
    const opener = openerOf(tabId);
    if (opener == null || !isHeld(opener)) return;
    reported.add(tabId);
    report(opener, tabId);
  }

  return {
    /** A tab was created: report it if it is already a claimable pop-up of a held tab. */
    created(tab) {
      consider(tab?.id);
    },
    /** The guard's change hook: report pop-ups that just became claimable. */
    changed({ added = [] }) {
      for (const tabId of added) consider(tabId);
    },
    forget: (tabId) => reported.delete(tabId),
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
 * @param {() => number} [deps.now]     Clock for waitedForUserMs.
 */
export function createEngineGuard({ role, chromeApi, fetchFn, hostUrl, now = () => Date.now() }) {
  const active = !!role && role.role === "engine";
  let state = active ? "unconfirmed" : "off";
  let reason = "the host application has not been asked yet";
  let claimable = new Set(); // CDP targetIds
  let ownerInput = new Map(); // targetId → user input seq (from the host's viewer)
  // targetIds where the user holds a key, mouse button or touch NOW. State,
  // not events: replaced whole from every payload, so a missed push is caught
  // up by the next one and no waiter can hang on a release already reported.
  let ownerHeld = new Set();
  // targetIds the user has a live view of now (`owner_viewing`): same rules as
  // owner_held — state, replaced whole from every (ordered) payload, kept only
  // where it names a claimable target. Absent = nobody viewing (older host).
  let ownerViewing = new Set();
  // targetId → opener targetId, for windows the host adopted whose opener is
  // claimable too (`opened_from`). Replaced whole from every payload. Only a
  // target listed here is a pop-up.
  let openedFrom = new Map();
  // Input commands waiting for the user to let go: {tabId, requestId, started, resolve, reject}.
  const holdWaiters = new Set();
  let tabToTarget = new Map(); // tabId → targetId (page targets)
  let allowedTabs = new Set(); // tabIds whose target is claimable
  // One fetch of the claimable set at a time; callers share it.
  let refreshing = null;
  // tabOfTarget callers waiting for a target the host just opened to map to
  // an allowed tab: targetId → Set<resolve>. Settled by swapAllowed.
  const targetWaiters = new Map();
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
    if (typeof path !== "string") throw new Error(`host.json has no ${pathKey}`);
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
    // A tab the host just opened for this agent has arrived: answer its opener.
    for (const tabId of diff.added) {
      const waiters = targetWaiters.get(tabToTarget.get(tabId));
      if (!waiters) continue;
      targetWaiters.delete(tabToTarget.get(tabId));
      for (const resolve of waiters) resolve(tabId);
    }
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
    if (state === "refused") throw refusedError();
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
    const viewing = Array.isArray(payload?.owner_viewing) ? payload.owner_viewing : [];
    ownerViewing = new Set(viewing.filter((t) => typeof t === "string" && claimable.has(t)));
    const of = payload?.opened_from && typeof payload.opened_from === "object" ? payload.opened_from : {};
    const nextOpened = new Map();
    for (const [tid, opener] of Object.entries(of)) {
      if (typeof opener === "string" && claimable.has(tid)) nextOpened.set(tid, opener);
    }
    openedFrom = nextOpened;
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

  /**
   * Fetch the claimable set; concurrent callers share one fetch. Never
   * rejects. There is no retry timer: a fetch that fails while unconfirmed
   * stays failed (fail closed) until the next signal fetches again — the
   * worker's relay socket opening, its keep-alive alarm, or a command that
   * needs the set (background.js) — or a host push applies the set directly.
   */
  function refresh() {
    if (!active || state === "refused") return Promise.resolve(undefined);
    if (refreshing) return refreshing;
    refreshing = refreshOnce().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  async function refreshOnce() {
    fetchAttempts++;
    try {
      const r = await hostFetch("claimablePath");
      return await apply(await r.json(), "fetch");
    } catch (e) {
      if (state === "refused") return undefined;
      if (state !== "confirmed") {
        reason = `the host application is not reachable: ${e?.message ?? e}`;
      } else {
        // Confirmed, but the host no longer answers: the held set can no
        // longer be trusted to report a release.
        abortHoldWaits(`the host application is not reachable: ${e?.message ?? e}`);
      }
      return undefined;
    }
  }

  /** Unconfirmed: fetch the set now (shared). Confirmed or inactive: nothing. */
  function refreshIfUnconfirmed() {
    if (!active || state !== "unconfirmed") return Promise.resolve(undefined);
    return refresh();
  }

  function refusedError() {
    return guardError(ENGINE_UNCONFIRMED, `This browser's extension refuses to serve: ${reason}`);
  }

  /**
   * A torn copy (item: startup): never serve. Terminal for this worker —
   * every path refuses, pushes are refused, and status() says why.
   */
  function refuse(why) {
    if (!active) return;
    state = "refused";
    reason = String(why);
    abortHoldWaits(reason);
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
    if (state === "refused") throw refusedError();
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

  function allowedTabOf(targetId) {
    for (const [tabId, tid] of tabToTarget) if (tid === targetId && isAllowed(tabId)) return tabId;
    return null;
  }

  /**
   * Resolve with the tab of a target the host just opened, once it is
   * claimable and mapped to a tab. No timer and no polling: the waiter is
   * registered first, then the set is fetched (if the target is not in it
   * yet) and the targets re-read once; after that it is answered by
   * swapAllowed, when a later payload (the host's push) or a re-map run on
   * a new tab (`tabAppeared`, from chrome.tabs.onCreated/onUpdated) adds
   * the tab. Bounded by the command's deadline (the daemon's watchdog).
   */
  async function tabOfTarget(targetId) {
    let resolveWait;
    const waited = new Promise((r) => (resolveWait = r));
    let waiters = targetWaiters.get(targetId);
    if (!waiters) targetWaiters.set(targetId, (waiters = new Set()));
    waiters.add(resolveWait);
    const stopWaiting = () => {
      waiters.delete(resolveWait);
      if (!waiters.size && targetWaiters.get(targetId) === waiters) targetWaiters.delete(targetId);
    };
    try {
      if (!claimable.has(targetId)) await refresh();
      try {
        await remap();
      } catch {
        /* counted in remap(); a later re-map answers */
      }
      const found = allowedTabOf(targetId);
      if (found != null) {
        stopWaiting();
        return found;
      }
      return await waited;
    } catch (e) {
      stopWaiting();
      throw e;
    }
  }

  /** A tab appeared or changed: re-read the targets if a tabOfTarget caller is waiting. */
  function tabAppeared() {
    if (!active || !targetWaiters.size) return;
    remap().catch(() => {});
  }

  /** The held tab that opened this tab, per the host's `opened_from` — else null. */
  function openerTabOf(tabId) {
    const openerTarget = openedFrom.get(tabToTarget.get(tabId));
    return openerTarget == null ? null : allowedTabOf(openerTarget);
  }

  return {
    active,
    role,
    start: () => (active ? refresh() : undefined),
    refresh,
    refreshIfUnconfirmed,
    refuse,
    update: (payload) => apply(payload, "push"),
    /** The newest applied payload's launch (null before one carried it). */
    launch: () => lastLaunch,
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
    /** Does the user have a live view of this (claimable) tab now? */
    userViewing: (tabId) =>
      active && state === "confirmed" && isAllowed(tabId) && ownerViewing.has(tabToTarget.get(tabId)),
    waitForUserRelease,
    abortHoldWaits,
    cancelHoldWait,
    tabOfTarget,
    tabAppeared,
    openerTabOf,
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
      viewingTargets: [...ownerViewing].slice(0, 20),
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
