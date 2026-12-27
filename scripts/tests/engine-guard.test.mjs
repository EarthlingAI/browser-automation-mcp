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
  let openedFrom = undefined;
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
      json: async () => ({ targets: set, owner_input: owner, ...(openedFrom ? { opened_from: openedFrom } : {}) }),
      text: async () => "",
    };
  };
  const guard = G.createEngineGuard({
    role: { ...ROLE },
    chromeApi,
    fetchFn,
    hostUrl: "host.json",
  });
  return {
    guard,
    chromeApi,
    calls,
    bringUp: (s, o = {}, of = undefined) => ((engineUp = true), (set = s), (owner = o), (openedFrom = of)),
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

test("engine unreachable keeps refusing with a clear reason and sets no timer; the next signal fetches again", async () => {
  const env = makeEnv({ targets: [[1, "A"]] });
  await env.guard.start();
  assert.equal(env.guard.status().state, "unconfirmed");
  assert.match(env.guard.status().reason, /host application is not reachable/);
  const e = await refusal(env.guard.assertTab(1, "snapshot"));
  assert.equal(e.code, G.ENGINE_UNCONFIRMED);
  assert.match(e.message, /not reachable/);
  // No retry by itself: nothing is fetched until a signal (relay open,
  // keep-alive alarm, a command needing the set) asks again.
  const fetchesBefore = env.calls.fetch.length;
  await new Promise((r) => setImmediate(r));
  assert.equal(env.calls.fetch.length, fetchesBefore, "no fetch without a signal");
  // Concurrent signals share one fetch.
  env.bringUp(["A"]);
  const hostCalls = () => env.calls.fetch.filter((c) => c.url !== "host.json").length;
  const before = hostCalls();
  await Promise.all([env.guard.refreshIfUnconfirmed(), env.guard.refreshIfUnconfirmed(), env.guard.refresh()]);
  assert.equal(hostCalls() - before, 1, "one shared fetch");
  assert.equal(env.guard.status().state, "confirmed");
  await env.guard.assertTab(1, "snapshot");
  // Confirmed: the signals fetch nothing more.
  await env.guard.refreshIfUnconfirmed();
  assert.equal(hostCalls() - before, 1);
});

test("a push confirms an unconfirmed guard without any fetch", async () => {
  const env = makeEnv({ targets: [[1, "A"]] });
  await env.guard.start(); // host down: unconfirmed
  await env.guard.update({ targets: ["A"], owner_input: {}, launch: "L", seq: 1 });
  assert.equal(env.guard.status().state, "confirmed");
  assert.equal(env.guard.launch(), "L");
  await env.guard.assertTab(1, "click");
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
  assert.equal(await env.guard.tabOfTarget("NEW"), 7);
  await env.guard.assertTab(7, "click");
});

test("tabOfTarget waits for the tab to appear (no timer): a new tab's re-map or the host's push answers it", async () => {
  const targets = [[1, "A"]];
  const env = makeEnv({ targets, claimable: ["A"] });
  await env.guard.start();
  // Claimable but its tab is not known to the browser yet.
  env.bringUp(["A", "NEW"]);
  let got = null;
  const p = env.guard.tabOfTarget("NEW").then((t) => (got = t));
  await new Promise((r) => setImmediate(r));
  assert.equal(got, null, "still waiting, nothing polled");
  // The tab appears (chrome.tabs.onCreated → tabAppeared re-reads the targets).
  targets.push([8, "NEW"]);
  env.guard.tabAppeared();
  assert.equal(await p, 8);
  // Not claimable yet when asked: the host's later push adds it.
  targets.push([9, "LATER"]);
  env.takeDown();
  let got2 = null;
  const p2 = env.guard.tabOfTarget("LATER").then((t) => (got2 = t));
  await new Promise((r) => setImmediate(r));
  assert.equal(got2, null);
  await env.guard.update({ targets: ["A", "NEW", "LATER"], owner_input: {} });
  assert.equal(await p2, 9);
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

// Pop-ups in the engine role: only a tab the host names in `opened_from`, with
// a held opener, is one. The tracker is driven by the guard's change hook, as
// in the worker.
function popupEnv({ targets, claimable, held = [1] }) {
  const env = makeEnv({ targets, claimable });
  const reports = [];
  const popups = G.createPopupTracker({
    isClaimable: (id) => env.guard.tabAllowed(id),
    isHeld: (id) => held.includes(id),
    openerOf: (id) => env.guard.openerTabOf(id),
    report: (opener, tabId) => reports.push({ opener, tabId, claimable: env.guard.tabAllowed(tabId) }),
  });
  env.guard.onChange((d) => popups.changed(d));
  return { ...env, popups, reports };
}

test("popup: a second agent page is not a pop-up, whatever Chrome says its opener is", async () => {
  const targets = [[1, "A"]];
  const env = popupEnv({ targets, claimable: ["A"] });
  await env.guard.start();
  // The host opened a second page for the agent; Chrome set openerTabId to
  // the active (held) tab. No opened_from → not a pop-up.
  targets.push([5, "B"]);
  env.popups.created({ id: 5, openerTabId: 1 });
  await env.guard.update({ targets: ["A", "B"], owner_input: {} });
  assert.equal(env.guard.tabAllowed(5), true);
  assert.equal(env.guard.openerTabOf(5), null);
  assert.deepEqual(env.reports, []);
});

test("popup: a window the host adopted with opened_from naming a held opener is reported once", async () => {
  const targets = [[1, "A"]];
  const env = popupEnv({ targets, claimable: ["A"] });
  await env.guard.start();
  targets.push([6, "POP"]);
  env.popups.created({ id: 6 }); // not adopted yet: nothing
  assert.deepEqual(env.reports, []);
  await env.guard.update({ targets: ["A", "POP"], owner_input: {}, opened_from: { POP: "A" } });
  assert.deepEqual(env.reports, [{ opener: 1, tabId: 6, claimable: true }]);
  assert.equal(env.guard.openerTabOf(6), 1);
  // Revoked and re-adopted: still reported only once.
  await env.guard.update({ targets: ["A"], owner_input: {} });
  await env.guard.update({ targets: ["A", "POP"], owner_input: {}, opened_from: { POP: "A" } });
  assert.equal(env.reports.length, 1, "reported once");
});

test("popup: already claimable at creation is reported at once; an unheld opener or the host's own tab never is", async () => {
  const env = popupEnv({ targets: [[1, "A"], [2, "B"], [6, "POP"], [7, "POP2"], [9, "WATCH"]], claimable: ["A", "B"] });
  await env.guard.start();
  await env.guard.update({ targets: ["A", "B", "POP", "POP2"], owner_input: {}, opened_from: { POP: "A", POP2: "B", WATCH: "A" } });
  // POP was reported by the change hook as it was adopted; creation adds nothing.
  env.popups.created({ id: 6, openerTabId: 1 });
  assert.deepEqual(env.reports, [{ opener: 1, tabId: 6, claimable: true }]);
  // POP2's opener (tab 2) is not held by this agent.
  env.popups.created({ id: 7, openerTabId: 2 });
  // WATCH is named but not claimable: the host keeps it for itself.
  env.popups.created({ id: 9, openerTabId: 1 });
  assert.equal(env.guard.openerTabOf(9), null);
  assert.equal(env.reports.length, 1);
  // A forgotten (closed) tab is not reported later.
  env.popups.forget(6);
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

// ─── shared focus: pages the user is viewing ─────────────────────────

test("viewing: owner_viewing marks claimable pages with a live view; replaced whole, ordered, absent = nobody", async () => {
  const { guard, answer } = makeOrderedEnv([[1, "A"], [2, "B"], [3, "C"]]);
  const first = guard.start();
  await answer({ targets: ["A", "B"], owner_input: {}, owner_viewing: ["A", "C"], launch: "L", seq: 1 });
  await first;
  assert.equal(guard.userViewing(1), true);
  assert.equal(guard.userViewing(2), false);
  assert.equal(guard.userViewing(3), false, "a page outside the set is never viewed");
  assert.deepEqual(guard.status().viewingTargets, ["A"]);
  await guard.update({ targets: ["A", "B"], owner_input: {}, owner_viewing: ["B"], launch: "L", seq: 3 });
  assert.equal(guard.userViewing(1), false, "replaced whole");
  assert.equal(guard.userViewing(2), true);
  await guard.update({ targets: ["A", "B"], owner_input: {}, owner_viewing: ["A"], launch: "L", seq: 2 });
  assert.equal(guard.userViewing(1), false, "an older payload is not applied");
  assert.equal(guard.userViewing(2), true);
  await guard.update({ targets: ["A", "B"], owner_input: {}, launch: "L", seq: 4 });
  assert.equal(guard.userViewing(2), false, "no field (an older host) = nobody viewing");
});

test("viewing: the user's own Chrome (no role) is never viewed", () => {
  const guard = G.createEngineGuard({ role: {}, chromeApi: {}, fetchFn: async () => assert.fail("no fetch"), hostUrl: "x" });
  assert.equal(guard.userViewing(1), false);
});

test("shared focus: refusals carry their stable kind and plain message", () => {
  const here = G.sharedFocusError(G.USER_TYPING_HERE);
  assert.equal(here.code, "user_typing_here");
  assert.equal(here.message, "The user is typing in this field; use another field or ask them.");
  const unseen = G.sharedFocusError(G.USER_TEXT_UNSEEN, "12");
  assert.equal(unseen.code, "user_text_unseen");
  assert.match(unseen.message, /call browser_snapshot with scope:"12", and a larger maxChars if it is cut\. Or use append:true/);
  assert.match(
    G.sharedFocusError(G.USER_TEXT_UNSEEN, "f2:12").message,
    /with scope:"f2:12" and includeCrossOriginFrames:true,/,
    "a field in a cross-origin frame is found only by a snapshot that descends",
  );
  const notTaken = G.sharedFocusError(G.NOT_TAKEN);
  assert.equal(notTaken.code, "not_taken");
  assert.match(notTaken.message, /did not take the text while the user was using another field/);
  assert.equal(G.sharedFocusError(G.USER_TYPING_ELSEWHERE).code, "user_typing_elsewhere");
});

test("shared focus: textTaken allows masks and formatting but never an unchanged or emptied field", () => {
  assert.equal(G.textTaken({ before: "", after: "hello", text: "hello" }), true);
  assert.equal(G.textTaken({ before: "", after: "(555) 123-4567", text: "5551234567" }), true, "a mask");
  assert.equal(G.textTaken({ before: "ab", after: "abc", text: "c", append: true }), true);
  assert.equal(G.textTaken({ before: "old", after: "old", text: "new" }), false, "unchanged");
  assert.equal(G.textTaken({ before: "old", after: "", text: "new" }), false, "emptied");
  assert.equal(G.textTaken({ before: "x", after: null, text: "new" }), false, "could not be read back");
  assert.equal(G.textTaken({ before: "old", after: "", text: "" }), true, "clearing with empty text");
});

// ─── startup: a torn copy refuses to serve ──────────────────────────

test("startup: role and host.json decide the mode; a torn copy refuses and never serves as Chrome", async () => {
  const valid = { ...HOST, token: "t" };
  const present = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  const missing = async () => {
    throw new TypeError("Failed to fetch");
  };
  // The user's Chrome: stub role, no host.json.
  assert.deepEqual(await G.resolveStartup({ engineRole: false, fetchFn: missing, hostUrl: "h" }), { mode: "chrome" });
  assert.deepEqual(
    await G.resolveStartup({ engineRole: false, fetchFn: async () => ({ ok: false, status: 404 }), hostUrl: "h" }),
    { mode: "chrome" },
  );
  // A host's copy: engine role and a valid host.json.
  const eng = await G.resolveStartup({ engineRole: true, fetchFn: present(valid), hostUrl: "h" });
  assert.equal(eng.mode, "engine");
  assert.equal(eng.host.relayPort, 40123);
  // Stub role but a host.json: torn, refused — never the Chrome role.
  const stub = await G.resolveStartup({ engineRole: false, fetchFn: present(valid), hostUrl: "h" });
  assert.equal(stub.mode, "refused");
  assert.match(stub.reason, /role file does not say engine/);
  assert.match(stub.reason, /will not connect as the user's Chrome/);
  // Engine role, host.json missing or unreadable: refused.
  const noHost = await G.resolveStartup({ engineRole: true, fetchFn: missing, hostUrl: "h" });
  assert.equal(noHost.mode, "refused");
  assert.match(noHost.reason, /host\.json is missing or unreadable \(Failed to fetch\)/);
  const bad = await G.resolveStartup({ engineRole: true, fetchFn: present({ token: "t" }), hostUrl: "h" });
  assert.equal(bad.mode, "refused");
  assert.match(bad.reason, /host\.json is unreadable \(host\.json has no hostBrowserId\)/);
  const notJson = await G.resolveStartup({
    engineRole: true,
    fetchFn: async () => ({ ok: true, json: async () => JSON.parse("{") }),
    hostUrl: "h",
  });
  assert.equal(notJson.mode, "refused");
});

test("startup: a refused engine guard refuses everything, pushes included, and says why in status", async () => {
  const env = makeEnv({ targets: [[1, "A"]], claimable: ["A"] });
  env.guard.refuse("torn copy: host.json is missing");
  const st = env.guard.status();
  assert.equal(st.state, "refused");
  assert.equal(st.reason, "torn copy: host.json is missing");
  await assert.rejects(env.guard.update({ targets: ["A"], owner_input: {} }), /refuses to serve: torn copy/);
  assert.equal(await env.guard.refresh(), undefined);
  assert.equal(env.calls.fetch.length, 0, "a refused worker never asks the host");
  assert.equal(env.guard.status().state, "refused");
  const e = await refusal(env.guard.assertTab(1, "click"));
  assert.match(e.message, /refuses to serve/);
  assert.equal(env.guard.tabAllowed(1), false);
});

// ─── held/busy report ────────────────────────────────────────────────

test("held report: coalesced without a timer, seq rising across worker restarts, failure retried only on change", async () => {
  const posts = [];
  let finish = [];
  let fail = false;
  const post = (body) =>
    new Promise((resolve, reject) => {
      posts.push(body);
      finish.push(() => (fail ? reject(new Error("host down")) : resolve({ applied: true })));
    });
  const flush = async () => {
    const f = finish;
    finish = [];
    for (const fn of f) fn();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  let clock = 1000;
  const r = G.createHeldReporter({ post, now: () => clock });
  // No launch yet (before any payload carried one): nothing is sent.
  r.update({ launch: null, held: ["T1"], busy: null });
  assert.equal(posts.length, 0);
  r.update({ launch: "L", held: ["T1"], busy: null });
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { launch: "L", seq: 1000, held: ["T1"], busy: null });
  // A burst while that POST is in flight: only the latest state goes, after it completes.
  r.update({ launch: "L", held: ["T1"], busy: "T1" });
  r.update({ launch: "L", held: ["T2", "T1"], busy: "T2" });
  assert.equal(posts.length, 1, "one POST at a time");
  await flush();
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], { launch: "L", seq: 1001, held: ["T1", "T2"], busy: "T2" });
  await flush();
  // The same state again sends nothing.
  r.update({ launch: "L", held: ["T2", "T1"], busy: "T2" });
  assert.equal(posts.length, 2);
  // A failed POST is not retried by itself…
  fail = true;
  r.update({ launch: "L", held: ["T1"], busy: null });
  assert.equal(posts.length, 3);
  await flush();
  r.update({ launch: "L", held: ["T1"], busy: null });
  assert.equal(posts.length, 3, "unchanged state after a failure waits for a change");
  // …the next change sends the then-current state.
  fail = false;
  r.update({ launch: "L", held: [], busy: null });
  assert.equal(posts.length, 4);
  await flush();
  // A restarted worker (fresh reporter) in the same launch still rises: seq comes from the clock.
  clock = 5000;
  const again = G.createHeldReporter({ post, now: () => clock });
  again.update({ launch: "L", held: ["T9"], busy: null });
  assert.ok(posts.at(-1).seq > posts[3].seq);
});
