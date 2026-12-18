// Engine-browser guard state machine (browser-extension/engine-guard.js).
//
// The guard is the fail-closed half of the engine role: until the engine has
// confirmed which pages this agent may use, every tab / cookie / fetch path
// is refused (engine_unconfirmed); afterwards a tab outside the claimable set
// is refused (not_agent_page). It is self-contained ESM, loaded here through a
// data: URL so the extension folder needs no package.json.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../../browser-extension/engine-guard.js"), "utf8");
const G = await import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);

const ROLE = { role: "engine" };
const HOST = {
  hostBrowserId: "agent-a",
  relayPort: 40123,
  baseUrl: "http://host.test",
  claimablePath: "/agent/claimable",
  pagesPath: "/agent/pages",
  showPath: "/agent/pages/{target_id}/show",
};

// targets: CDP page targets the fake browser has (tabId ↔ targetId).
function makeEnv({ targets = [], claimable = null, ownerInput = {}, tokens = ["t1"] } = {}) {
  const calls = { fetch: [], attach: [], exec: [], cookies: 0, update: [], remove: [] };
  let engineUp = claimable !== null;
  let set = claimable ?? [];
  let owner = ownerInput;
  let tokenIdx = 0;
  const timers = [];
  const chromeApi = {
    debugger: {
      getTargets: async () => targets.map(([tabId, id]) => ({ type: "page", tabId, id })),
      attach: async (t) => calls.attach.push(t.tabId),
    },
    scripting: { executeScript: async (inj) => calls.exec.push(inj.target.tabId) },
    cookies: { getAll: async () => (calls.cookies++, []) },
    tabs: {
      update: async (id) => calls.update.push(id),
      remove: async (id) => calls.remove.push(id),
    },
  };
  const fetchFn = async (url, init) => {
    calls.fetch.push({ url, init });
    if (url === "host.json") {
      const token = tokens[Math.min(tokenIdx++, tokens.length - 1)];
      return { ok: true, json: async () => ({ ...HOST, token }) };
    }
    if (!engineUp) throw new Error("connect ECONNREFUSED");
    return {
      ok: true,
      status: 200,
      json: async () => ({ targets: set, owner_input: owner }),
      text: async () => "",
    };
  };
  const guard = G.createEngineGuard({
    role: { ...ROLE },
    chromeApi,
    fetchFn,
    hostUrl: "host.json",
    retryMs: 500,
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimer: () => {},
  });
  return {
    guard,
    chromeApi,
    calls,
    timers,
    bringUp: (s, o = {}) => ((engineUp = true), (set = s), (owner = o)),
    takeDown: () => (engineUp = false),
  };
}

async function refusal(p) {
  try {
    await p;
  } catch (e) {
    return e;
  }
  assert.fail("expected a refusal");
}

test("no role → guard is off and allows everything", async () => {
  const guard = G.createEngineGuard({
    role: {},
    chromeApi: {},
    fetchFn: async () => assert.fail("must not fetch"),
    hostUrl: "x",
  });
  assert.equal(guard.active, false);
  assert.equal(guard.isConfirmed(), true);
  assert.equal(guard.tabAllowed(123), true);
  await guard.assertTab(123, "x");
  assert.deepEqual(guard.wrapChromeApis({}), {});
  assert.equal(guard.start(), undefined);
});

test("cold start is unconfirmed: tab, cookie and list paths refuse with engine_unconfirmed", async () => {
  const { guard } = makeEnv({ targets: [[1, "A"]] });
  assert.equal(guard.status().state, "unconfirmed");
  assert.equal(guard.tabAllowed(1), false);
  const e = await refusal(guard.assertTab(1, "click"));
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  assert.match(e.message, /not yet confirmed/);
  assert.throws(() => guard.assertConfirmed("cookies"), (err) => err.code === G.ENGINE_UNCONFIRMED);
});

test("engine unreachable keeps refusing and retries every 500 ms with a clear reason", async () => {
  const env = makeEnv({ targets: [[1, "A"]] });
  await env.guard.start();
  assert.equal(env.guard.status().state, "unconfirmed");
  assert.match(env.guard.status().reason, /host application is not reachable/);
  assert.equal(env.timers.length, 1);
  assert.equal(env.timers[0].ms, 500);
  // Second failed attempt schedules another retry.
  await env.timers[0].fn();
  assert.equal(env.timers.length, 2);
  const e = await refusal(env.guard.assertTab(1, "snapshot"));
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  assert.match(e.message, /not reachable/);
  // Engine comes up → the next retry confirms.
  env.bringUp(["A"]);
  await env.timers[1].fn();
  assert.equal(env.guard.status().state, "confirmed");
  await env.guard.assertTab(1, "snapshot");
});

test("host.json (token + endpoints) is read with no-store on every host call; token sent as Bearer", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"], tokens: ["first", "second"] });
  await env.guard.refresh();
  await env.guard.refresh();
  const tokenReads = env.calls.fetch.filter((c) => c.url === "host.json");
  assert.equal(tokenReads.length, 2);
  for (const r of tokenReads) assert.equal(r.init.cache, "no-store");
  const engineCalls = env.calls.fetch.filter((c) => c.url.startsWith("http://host.test"));
  assert.equal(engineCalls[0].url, "http://host.test/agent/claimable");
  assert.equal(engineCalls[0].init.headers.authorization, "Bearer first");
  assert.equal(engineCalls[1].init.headers.authorization, "Bearer second");
  assert.equal(engineCalls[0].init.cache, "no-store");
});

test("confirmed: claimable tabs pass, others refuse with not_agent_page", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "WATCH"]], claimable: ["A"] });
  await env.guard.start();
  await env.guard.assertTab(1, "click");
  const e = await refusal(env.guard.assertTab(2, "click"));
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  assert.match(e.message, /not one of your pages/);
  assert.deepEqual(env.guard.allowedTabIds(), [1]);
  assert.equal(env.guard.tabAllowed(2), false);
});

test("push update: added and revoked tabs reach the change hook at once", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "B"]], claimable: ["A"] });
  const changes = [];
  let confirms = 0;
  env.guard.onChange((d) => changes.push(d));
  env.guard.onConfirm(() => confirms++);
  await env.guard.start();
  assert.equal(confirms, 1);
  await env.guard.update({ targets: ["B"], owner_input: {} });
  assert.equal(confirms, 1, "confirm hook fires once per worker life");
  // The revocation is reported at once (from the mapping already held), the
  // adoption once the re-map maps it: two diffs, each change exactly once.
  assert.deepEqual(changes.slice(-2), [
    { added: [], removed: [1] },
    { added: [2], removed: [] },
  ]);
  const e = await refusal(env.guard.assertTab(1, "click"));
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  await env.guard.assertTab(2, "click");
});

test("owner input seq is read per tab through its target", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"], ownerInput: { A: 3 } });
  await env.guard.start();
  assert.equal(env.guard.ownerSeq(1), 3);
  await env.guard.update({ targets: ["A"], owner_input: { A: 5 } });
  assert.equal(env.guard.ownerSeq(1), 5);
  assert.equal(env.guard.ownerSeq(99), 0);
});

test("wrapped chrome APIs refuse event-driven paths outside the set", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "WATCH"]] });
  const wrapped = env.guard.wrapChromeApis(env.chromeApi);
  assert.deepEqual(Object.keys(wrapped).sort(), ["attach", "executeScript", "getAll", "remove", "update"]);
  // Unconfirmed: even a would-be agent tab is refused.
  let e = await refusal(env.chromeApi.debugger.attach({ tabId: 1 }, "1.3"));
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  e = await refusal(env.chromeApi.cookies.getAll({ url: "https://x.test" }));
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  env.bringUp(["A"]);
  await env.guard.refresh();
  await env.chromeApi.debugger.attach({ tabId: 1 }, "1.3");
  await env.chromeApi.scripting.executeScript({ target: { tabId: 1 } });
  await env.chromeApi.tabs.update(1, { url: "https://x.test" });
  e = await refusal(env.chromeApi.debugger.attach({ tabId: 2 }, "1.3"));
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  e = await refusal(env.chromeApi.scripting.executeScript({ target: { tabId: 2 } }));
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  e = await refusal(env.chromeApi.tabs.remove([1, 2]));
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  // tabs.update without a tab id (= "current tab") is never allowed.
  e = await refusal(env.chromeApi.tabs.update({ url: "https://x.test" }));
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  assert.deepEqual(env.calls.attach, [1]);
  assert.deepEqual(env.calls.exec, [1]);
  assert.deepEqual(env.calls.update, [1]);
  assert.deepEqual(env.calls.remove, []);
});

test("a page the engine just opened is mapped on demand", async () => {
  const targets = [[1, "A"]];
  const env = makeEnv({ targets, claimable: ["A"] });
  await env.guard.start();
  targets.push([7, "NEW"]);
  env.bringUp(["A", "NEW"]);
  assert.equal(await env.guard.tabOfTarget("NEW", 1000), 7);
  await env.guard.assertTab(7, "click");
});

test("hostFetch substitutes {target_id} into showPath", async () => {
  const env = makeEnv({ targets: [[1, "A/1"]], claimable: ["A/1"] });
  await env.guard.hostFetch("showPath", { method: "POST" }, { target_id: "A/1" });
  const call = env.calls.fetch.at(-1);
  assert.equal(call.url, "http://host.test/agent/pages/A%2F1/show");
  assert.equal(call.init.method, "POST");
});

test("validateHostConfig requires every host.json field", () => {
  const ok = G.validateHostConfig({ ...HOST, token: "t", baseUrl: "http://h:1/" });
  assert.equal(ok.baseUrl, "http://h:1");
  assert.equal(ok.relayPort, 40123);
  for (const k of ["token", "hostBrowserId", "baseUrl", "claimablePath", "pagesPath", "showPath", "relayPort"]) {
    const bad = { ...HOST, token: "t" };
    delete bad[k];
    assert.throws(() => G.validateHostConfig(bad), new RegExp(k));
  }
  assert.throws(() => G.validateHostConfig({ ...HOST, token: "t", showPath: "/show" }), /target_id/);
});

// Pop-ups in the engine role are reported only once claimable. The tracker is
// driven by the guard's own change hook, as in the worker.
function popupEnv({ targets, claimable, held = [1] }) {
  const env = makeEnv({ targets, claimable });
  const reports = [];
  const popups = G.createPopupTracker({
    isClaimable: (id) => env.guard.tabAllowed(id),
    isHeld: (id) => held.includes(id),
    report: (opener, tabId) => reports.push({ opener, tabId, claimable: env.guard.tabAllowed(tabId) }),
  });
  env.guard.onChange((d) => popups.changed(d));
  return { ...env, popups, reports };
}

test("popup: a tab the host keeps for itself is never reported, even with a held opener", async () => {
  const targets = [[1, "A"]];
  const env = popupEnv({ targets, claimable: ["A"] });
  await env.guard.start();
  targets.push([9, "WATCH"]);
  assert.equal(env.popups.created({ id: 9, openerTabId: 1 }), true, "awaits adoption");
  await env.guard.refresh(); // host answers: WATCH is not claimable
  await env.guard.update({ targets: ["A"], owner_input: {} });
  assert.deepEqual(env.reports, []);
  // Its close is forgotten without a report.
  env.popups.forget(9);
  await env.guard.update({ targets: ["A", "WATCH"], owner_input: {} });
  assert.deepEqual(env.reports, [], "a forgotten tab is not reported later");
  // A tab opened by a page the agent does not hold is not tracked at all.
  assert.equal(env.popups.created({ id: 10, openerTabId: 2 }), false);
});

test("popup: one adopted after creation is reported once, when it becomes claimable", async () => {
  const targets = [[1, "A"]];
  const env = popupEnv({ targets, claimable: ["A"] });
  await env.guard.start();
  targets.push([5, "POP"]);
  assert.equal(env.popups.created({ id: 5, openerTabId: 1 }), true);
  assert.deepEqual(env.reports, [], "not reported before the host adopts it");
  await env.guard.update({ targets: ["A", "POP"], owner_input: {} });
  assert.deepEqual(env.reports, [{ opener: 1, tabId: 5, claimable: true }]);
  await env.guard.update({ targets: ["A"], owner_input: {} });
  await env.guard.update({ targets: ["A", "POP"], owner_input: {} });
  assert.equal(env.reports.length, 1, "reported once");
});

test("popup: one already claimable at creation is reported at once", async () => {
  const env = popupEnv({ targets: [[1, "A"], [6, "POP"]], claimable: ["A", "POP"] });
  await env.guard.start();
  assert.equal(env.popups.created({ id: 6, openerTabId: 1 }), false);
  assert.deepEqual(env.reports, [{ opener: 1, tabId: 6, claimable: true }]);
});

// ─── confirmation robustness + diagnostics ──────────────────────────

test("a remap that throws on the first apply still runs the confirm hooks, once, and is counted", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"] });
  const real = env.chromeApi.debugger.getTargets;
  let fail = true;
  env.chromeApi.debugger.getTargets = async () => {
    if (fail) throw new Error("targets not ready");
    return real();
  };
  let confirms = 0;
  env.guard.onConfirm(() => confirms++);
  await env.guard.start();
  assert.equal(env.guard.isConfirmed(), true);
  assert.equal(confirms, 1, "the daemon still hears the confirmation");
  const d = env.guard.status().diagnostics;
  assert.equal(d.remapFailures, 1);
  assert.equal(d.applyFailures, 0, "the set was applied; only the tab mapping failed");
  assert.equal(d.confirmHookRuns, 1);
  assert.deepEqual(d.recentErrors.map((e) => [e.where, e.error]), [["remap", "targets not ready"]]);
  // The tab mapping recovers on demand; the hooks do not run again.
  fail = false;
  await env.guard.assertTab(1, "click");
  await env.guard.update({ targets: ["A"], owner_input: {} });
  assert.equal(confirms, 1);
});

test("concurrent applies: the first to finish its remap runs the confirm hooks, even if another never finishes", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"] });
  const real = env.chromeApi.debugger.getTargets;
  let calls = 0;
  env.chromeApi.debugger.getTargets = () => (++calls === 1 ? new Promise(() => {}) : real());
  let confirms = 0;
  env.guard.onConfirm(() => confirms++);
  void env.guard.start(); // its remap hangs
  await new Promise((r) => setImmediate(r));
  assert.equal(env.guard.isConfirmed(), true);
  await env.guard.update({ targets: ["A"], owner_input: {} }); // host push
  assert.equal(confirms, 1);
  assert.equal(env.guard.tabAllowed(1), true);
  assert.deepEqual(env.guard.status().diagnostics.applies, { fetch: 1, push: 1 });
});

test("a revoked page is refused at once, even while the new set's remap is in flight", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "B"]], claimable: ["A", "B"] });
  const changes = [];
  env.guard.onChange((d) => changes.push(d));
  await env.guard.start();
  assert.equal(env.guard.tabAllowed(2), true);
  env.chromeApi.debugger.getTargets = () => new Promise(() => {});
  void env.guard.update({ targets: ["A"], owner_input: {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.guard.tabAllowed(2), false);
  assert.equal(env.guard.tabAllowed(1), true);
  // The revocation reaches the change hook at once (detach, lease drop), not
  // only after a tab mapping that may never come.
  assert.deepEqual(changes.at(-1), { added: [], removed: [2] });
  assert.deepEqual(env.guard.explainTab(2), {
    tabId: 2,
    active: true,
    state: "confirmed",
    targetId: "B",
    targetClaimable: false,
    inAllowedTabs: false, // dropped from the allowed tabs at once, not after the re-map
    allowed: false,
  });
});

test("hook failures and apply failures are counted with their source", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"] });
  env.guard.onConfirm(() => {
    throw new Error("hook boom");
  });
  await env.guard.start();
  const d = env.guard.status().diagnostics;
  assert.equal(d.hookFailures, 1);
  assert.equal(d.confirmHookRuns, 1);
  assert.deepEqual(d.recentErrors.at(-1).where, "hook:confirm");
  // recentErrors is bounded.
  env.chromeApi.debugger.getTargets = async () => {
    throw new Error("x");
  };
  for (let i = 0; i < 10; i++) await env.guard.update({ targets: ["A"], owner_input: {} });
  const after = env.guard.status().diagnostics;
  assert.equal(after.remapFailures, 10);
  assert.equal(after.recentErrors.length, 5);
  assert.deepEqual(after.applies, { fetch: 1, push: 10 });
  assert.ok(JSON.stringify(env.guard.status()).length < 4096, "small enough for the host's status read");
});

test("relay diagnostics count dropped sends by type, keep the last few, and record pop-up reports", () => {
  let t = 1000;
  const r = G.createRelayDiagnostics({ realm: "realm-1", now: () => t++ });
  assert.equal(r.connecting(), 1);
  r.dropped({ type: "engine_confirmed" }, 0, 1);
  r.dropped({ id: "abc", ok: true }, 3, 1);
  r.dropped({ type: "popup_opened" }, undefined, undefined);
  r.opened();
  r.sent();
  r.confirmAnnounced();
  for (let i = 0; i < 6; i++) r.dropped({ type: "tab_updated" }, 2, 1);
  r.popupReported({
    openerTabId: 1,
    tabId: 9,
    why: { tabId: 9, allowed: true, targetId: "A" },
    readyState: 1,
    socketSeq: 1,
  });
  const s = r.status(1, 1);
  assert.equal(s.realm, "realm-1");
  assert.equal(s.socket, "open");
  assert.equal(s.socketSeq, 1);
  assert.deepEqual(
    { connects: s.connects, opens: s.opens, closes: s.closes, sent: s.sent, confirmAnnounced: s.confirmAnnounced },
    { connects: 1, opens: 1, closes: 0, sent: 1, confirmAnnounced: 1 },
  );
  assert.deepEqual(s.sendsDropped, { engine_confirmed: 1, response: 1, popup_opened: 1, tab_updated: 6 });
  assert.equal(s.lastDropped.length, 5, "bounded");
  assert.deepEqual(s.lastDropped.at(-1), { type: "tab_updated", readyState: "closing", socketSeq: 1, at: 1008 });
  assert.equal(r.status(undefined, undefined).socket, "none");
  assert.deepEqual(s.popups, [
    { at: 1009, openerTabId: 1, tabId: 9, why: { tabId: 9, allowed: true, targetId: "A" }, readyState: "open", socketSeq: 1 },
  ]);
  const first = G.createRelayDiagnostics();
  first.dropped({ type: "engine_confirmed" }, 0, 1);
  assert.equal(first.status().lastDropped[0].readyState, "connecting");
});

// ─── every tab-mapping swap reports its diff ─────────────────────────

test("an adoption absorbed by assertTab's re-map still reaches the change hook", async () => {
  const targets = [[1, "A"]];
  const env = makeEnv({ targets, claimable: ["A", "C"] }); // C has no tab yet
  const changes = [];
  env.guard.onChange((d) => changes.push(d));
  await env.guard.start();
  assert.deepEqual(changes, [{ added: [1], removed: [] }]);
  targets.push([3, "C"]); // the host's page now has a tab
  await env.guard.assertTab(3, "click"); // its re-map absorbs the adoption
  assert.deepEqual(changes.at(-1), { added: [3], removed: [] });
  // The next apply sees no new difference and reports nothing twice.
  await env.guard.update({ targets: ["A", "C"], owner_input: {} });
  assert.equal(changes.filter((c) => c.added.includes(3)).length, 1);
});

test("a revocation absorbed by a concurrent re-map is reported exactly once", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "B"]], claimable: ["A", "B"] });
  const changes = [];
  env.guard.onChange((d) => changes.push(d));
  await env.guard.start();
  let release;
  const real = env.chromeApi.debugger.getTargets;
  env.chromeApi.debugger.getTargets = () => new Promise((r) => (release = () => r(real())));
  const applying = env.guard.update({ targets: ["A"], owner_input: {} });
  env.chromeApi.debugger.getTargets = real;
  await env.guard.tabOfTarget("A"); // a re-map completing while the apply's is in flight
  release();
  await applying;
  assert.equal(changes.filter((c) => c.removed.includes(2)).length, 1);
  assert.equal(env.guard.tabAllowed(2), false);
});

// ─── payload order (seq) ─────────────────────────────────────────────

/** A guard whose claimable fetch answers only when the test says so. */
function makeOrderedEnv(targets) {
  const answers = [];
  const fetchFn = async (url) => {
    if (url === "host.json") return { ok: true, json: async () => ({ ...HOST, token: "t" }) };
    return new Promise((r) => answers.push((body) => r({ ok: true, status: 200, json: async () => body, text: async () => "" })));
  };
  const guard = G.createEngineGuard({
    role: { ...ROLE },
    chromeApi: { debugger: { getTargets: async () => targets.map(([tabId, id]) => ({ type: "page", tabId, id })) } },
    fetchFn,
    hostUrl: "host.json",
    setTimer: () => 0,
    clearTimer: () => {},
  });
  const answer = async (body) => {
    while (!answers.length) await new Promise((r) => setImmediate(r));
    answers.shift()(body);
  };
  return { guard, answer };
}

test("seq: a delayed fetch answer older than an applied push does not re-admit a revoked page", async () => {
  const { guard, answer } = makeOrderedEnv([[1, "A"], [2, "B"]]);
  const first = guard.start();
  await answer({ targets: ["A", "B"], owner_input: {}, seq: 3 });
  await first;
  assert.equal(guard.tabAllowed(2), true);
  const inFlight = guard.refresh(); // its answer was written at seq 4…
  await guard.update({ targets: ["A"], owner_input: {}, owner_held: [], seq: 5 }); // …the push revoking B at 5
  assert.equal(guard.tabAllowed(2), false);
  await answer({ targets: ["A", "B"], owner_input: {}, owner_held: ["A"], seq: 4 });
  await inFlight;
  assert.equal(guard.tabAllowed(2), false, "stale answer ignored");
  assert.equal(guard.userHolding(1), false, "owner_held follows the same order");
  assert.equal(guard.status().diagnostics.staleSkipped, 1);
  // An equal seq is not newer either; a newer one applies.
  await guard.update({ targets: ["A", "B"], owner_input: {}, seq: 5 });
  assert.equal(guard.tabAllowed(2), false);
  await guard.update({ targets: ["A", "B"], owner_input: {}, owner_held: ["A"], seq: 6 });
  assert.equal(guard.tabAllowed(2), true);
  assert.equal(guard.userHolding(1), true);
});

test("seq: a new launch resets the order; a payload without seq still applies", async () => {
  const { guard, answer } = makeOrderedEnv([[1, "A"], [2, "B"]]);
  const first = guard.start();
  await answer({ targets: ["A", "B"], owner_input: {}, seq: 40, launch: "g1" });
  await first;
  await guard.update({ targets: ["A"], owner_input: {}, seq: 1, launch: "g2" }); // host relaunched
  assert.equal(guard.tabAllowed(2), false);
  await guard.update({ targets: ["A", "B"], owner_input: {}, seq: 39, launch: "g1" }); // a different launch is applied
  assert.equal(guard.tabAllowed(2), true);
  await guard.update({ targets: ["A"], owner_input: {} }); // a host that sends no seq
  assert.equal(guard.tabAllowed(2), false);
});

// ─── input waits while the user holds a key, button or touch ─────────

/** Run `act` only after the guard lets input through — the dispatcher's shape. */
function inputCall(guard, tabId, requestId = "r1") {
  const call = { acted: false, waited: false };
  call.done = guard
    .waitForUserRelease(tabId, { requestId, onWait: () => (call.waited = true) })
    .then((ms) => {
      call.acted = true;
      return ms;
    });
  return call;
}
const tick = () => new Promise((r) => setImmediate(r));

test("hold: input waits while the user holds the page and proceeds on a payload without it", async () => {
  let t = 1000;
  const targets = [[1, "A"], [2, "B"]];
  const env = makeEnv({ targets, claimable: ["A", "B"] });
  const guard = G.createEngineGuard({
    role: { ...ROLE },
    chromeApi: env.chromeApi,
    fetchFn: async (url) =>
      url === "host.json"
        ? { ok: true, json: async () => ({ ...HOST, token: "t" }) }
        : { ok: true, status: 200, json: async () => ({ targets: ["A", "B"], owner_input: {}, owner_held: ["A"], launch: "L", seq: 0 }) },
    hostUrl: "host.json",
    setTimer: () => 0,
    clearTimer: () => {},
    now: () => t,
  });
  await guard.start();
  assert.equal(guard.userHolding(1), true);
  const call = inputCall(guard, 1);
  await tick();
  assert.equal(call.waited, true);
  assert.equal(call.acted, false, "no input while held");
  // Another held-free page is not held up.
  assert.equal(await guard.waitForUserRelease(2), null);
  // A payload still holding A keeps waiting; one without A releases it.
  await guard.update({ targets: ["A", "B"], owner_input: {}, owner_held: ["A"], launch: "L", seq: 1 });
  await tick();
  assert.equal(call.acted, false);
  t = 1750;
  await guard.update({ targets: ["A", "B"], owner_input: {}, owner_held: [], launch: "L", seq: 2 });
  assert.equal(await call.done, 750, "ms waited");
  assert.equal(call.acted, true);
});

test("hold: a replaced set from a later payload releases a waiter whose release push was missed", async () => {
  const { guard, answer } = makeOrderedEnv([[1, "A"]]);
  const first = guard.start();
  await answer({ targets: ["A"], owner_input: {}, owner_held: ["A"], launch: "L", seq: 4 });
  await first;
  const call = inputCall(guard, 1);
  await tick();
  assert.equal(call.waited, true);
  // seq 5 (the release) never arrived; a fetch answers with the current state.
  const fetched = guard.refresh();
  await answer({ targets: ["A"], owner_input: {}, owner_held: [], launch: "L", seq: 6 });
  await fetched;
  assert.equal(typeof (await call.done), "number");
  assert.equal(call.acted, true);
});

test("hold: reads never wait; only input and page-moving commands do", async () => {
  for (const kind of ["navigate", "navigate_back", "click", "click_xy", "draw", "type", "select_option", "hover", "scroll", "upload", "press_key", "drag", "drop"])
    assert.equal(G.dispatchesInput({ kind }), true, kind);
  assert.equal(G.dispatchesInput({ kind: "clipboard", op: "write" }), true);
  for (const kind of ["snapshot_capture", "evaluate", "tabs_query", "network_requests", "console_messages", "cookies", "fetch", "resolve_ref", "wait_for", "annotate_image", "indicator_state", "resize", "set_focus_emulation", "handle_dialog"])
    assert.equal(G.dispatchesInput({ kind }), false, kind);
  assert.equal(G.dispatchesInput({ kind: "clipboard", op: "read" }), false);
  assert.equal(G.dispatchesInput(undefined), false);
});

test("hold: a tab leaving the set ends its waiter with not_agent_page and never acts", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "B"]], claimable: ["A", "B"] });
  await env.guard.start();
  await env.guard.update({ targets: ["A", "B"], owner_input: {}, owner_held: ["B"] });
  const call = inputCall(env.guard, 2);
  await tick();
  await env.guard.update({ targets: ["A"], owner_input: {}, owner_held: [] });
  const e = await refusal(call.done);
  assert.equal(e.code, G.NOT_AGENT_PAGE);
  assert.equal(call.acted, false);
  // A tab closed while waiting ends the same way.
  await env.guard.update({ targets: ["A"], owner_input: {}, owner_held: ["A"] });
  const closing = inputCall(env.guard, 1, "r2");
  await tick();
  env.guard.forgetTab(1);
  assert.equal((await refusal(closing.done)).code, G.NOT_AGENT_PAGE);
  assert.equal(closing.acted, false);
});

test("hold: losing the feed ends every waiter without acting; a deadline cancel ends one", async () => {
  const env = makeEnv({ targets: [[1, "A"], [2, "B"]], claimable: ["A", "B"] });
  await env.guard.start();
  await env.guard.update({ targets: ["A", "B"], owner_input: {}, owner_held: ["A", "B"] });
  const a = inputCall(env.guard, 1, "ra");
  const b = inputCall(env.guard, 2, "rb");
  await tick();
  // The call's deadline passed for one of them.
  env.guard.cancelHoldWait("rb");
  assert.equal((await refusal(b.done)).code, G.USER_HELD);
  // The connection carrying the calls closed: the rest end, nothing acts on the stale set.
  env.guard.abortHoldWaits("the connection to the automation server closed");
  const e = await refusal(a.done);
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  assert.match(e.message, /nothing was done/);
  assert.equal(a.acted || b.acted, false);
});

test("hold: the host becoming unreachable while confirmed ends waiters without acting", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"] });
  await env.guard.start();
  await env.guard.update({ targets: ["A"], owner_input: {}, owner_held: ["A"] });
  const call = inputCall(env.guard, 1);
  await tick();
  env.takeDown(); // the host no longer answers
  await env.guard.refresh();
  const e = await refusal(call.done);
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  assert.match(e.message, /not reachable/);
  assert.equal(call.acted, false);
  assert.equal(env.guard.isConfirmed(), true, "the guard stays confirmed; only waits end");
});

test("hold: the user's own Chrome (no role) never waits", async () => {
  const guard = G.createEngineGuard({ role: {}, chromeApi: {}, fetchFn: async () => assert.fail("no fetch"), hostUrl: "x" });
  assert.equal(await guard.waitForUserRelease(1, { onWait: () => assert.fail("must not wait") }), null);
  assert.equal(guard.userHolding(1), false);
});
