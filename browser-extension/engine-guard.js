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

/**
 * @param {object} deps
 * @param {object|null} deps.role       The role object ({role:"engine"}) or {}/null.
 * @param {object} deps.chromeApi       `chrome` (or a test double): debugger.getTargets is required.
 * @param {Function} deps.fetchFn       fetch implementation.
 * @param {string} deps.hostUrl         URL of host.json (chrome.runtime.getURL("host.json")).
 * @param {number} [deps.retryMs=500]
 * @param {Function} [deps.setTimer]    setTimeout-compatible.
 * @param {Function} [deps.clearTimer]  clearTimeout-compatible.
 */
export function createEngineGuard({
  role,
  chromeApi,
  fetchFn,
  hostUrl,
  retryMs = 500,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const active = !!role && role.role === "engine";
  let state = active ? "unconfirmed" : "off";
  let reason = "the host application has not been asked yet";
  let claimable = new Set(); // CDP targetIds
  let ownerInput = new Map(); // targetId → user input seq (from the host's viewer)
  let tabToTarget = new Map(); // tabId → targetId (page targets)
  let allowedTabs = new Set(); // tabIds whose target is claimable
  let retryTimer = null;
  let fetchAttempts = 0;
  let confirmedAt = null;
  const changeHooks = [];
  const confirmHooks = [];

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

  async function remap() {
    const targets = await chromeApi.debugger.getTargets();
    const nextTabToTarget = new Map();
    for (const t of targets ?? []) {
      if (t.type === "page" && t.tabId != null) nextTabToTarget.set(t.tabId, t.id);
    }
    const before = allowedTabs;
    const after = new Set();
    for (const [tabId, tid] of nextTabToTarget) if (claimable.has(tid)) after.add(tabId);
    tabToTarget = nextTabToTarget;
    allowedTabs = after;
    return {
      added: [...after].filter((t) => !before.has(t)),
      removed: [...before].filter((t) => !after.has(t)),
    };
  }

  async function apply(payload, source) {
    const targets = Array.isArray(payload?.targets) ? payload.targets : [];
    claimable = new Set(targets.filter((t) => typeof t === "string"));
    const oi = payload?.owner_input && typeof payload.owner_input === "object" ? payload.owner_input : {};
    const nextOwner = new Map();
    for (const [tid, seq] of Object.entries(oi)) {
      if (Number.isFinite(seq)) nextOwner.set(tid, seq);
    }
    ownerInput = nextOwner;
    const wasConfirmed = state === "confirmed";
    state = "confirmed";
    reason = "";
    if (confirmedAt == null) confirmedAt = Date.now();
    const diff = await remap();
    if (!wasConfirmed) for (const fn of confirmHooks) await safe(fn, source);
    if (diff.added.length || diff.removed.length)
      for (const fn of changeHooks) await safe(fn, diff);
    return { state, size: claimable.size, ...diff };
  }

  async function safe(fn, arg) {
    try {
      await fn(arg);
    } catch (e) {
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
      }
      return undefined;
    }
  }

  function assertConfirmed(what) {
    if (!active) return;
    if (state !== "confirmed") throw unconfirmedError(what);
  }

  async function assertTab(tabId, what) {
    if (!active) return;
    assertConfirmed(what);
    if (tabId != null && allowedTabs.has(tabId)) return;
    // A page the host just opened may not be mapped yet: re-read targets once.
    if (tabId != null) {
      await remap();
      if (allowedTabs.has(tabId)) return;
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
        if (tid === targetId && allowedTabs.has(tabId)) return tabId;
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
    tabAllowed: (tabId) => !active || (state === "confirmed" && allowedTabs.has(tabId)),
    allowedTabIds: () => [...allowedTabs],
    targetOf: (tabId) => tabToTarget.get(tabId),
    ownerSeq: (tabId) => ownerInput.get(tabToTarget.get(tabId)) ?? 0,
    forgetTab: (tabId) => {
      allowedTabs.delete(tabId);
      tabToTarget.delete(tabId);
    },
    tabOfTarget,
    wrapChromeApis,
    onChange: (fn) => changeHooks.push(fn),
    onConfirm: (fn) => confirmHooks.push(fn),
    status: () => ({
      role: active ? "engine" : "off",
      state,
      reason,
      claimable: claimable.size,
      allowedTabs: [...allowedTabs],
      fetchAttempts,
      confirmedAt,
    }),
  };
}
