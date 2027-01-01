// Multi-browser daemon: routing, tab-id namespacing, per-agent reachability,
// protocol versioning and the shutdown request.
//
// Pure helpers are tested through test-exports; the wire behaviour runs a REAL
// daemon (`dist/index.js --daemon`) in a temp runtime dir with BOTH relay
// ports overridden to free ephemeral ports — it never binds or dials 9223 or
// 9224 — and drives it with fake extensions (ws, extension Origin) and fake
// bridges (JSON lines over TCP).

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, createConnection } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  BrowserIndex,
  TAB_ID_STRIDE,
  parseBrowserParam,
  reachableKeys,
  resolveChoice,
  globalizeResult,
  globalizeEnv,
  globalizeRefusal,
  hostMatches,
  parseNetstatListeningPid,
  parseLsofPid,
  parseSsListeningPid,
  looksLikeDaemonCommandLine,
  serverInstructions,
  SERVER_INSTRUCTIONS,
  DAEMON_PROTOCOL_VERSION,
  BROWSER_EXTENSION_ORIGIN,
  DAEMON_HANDOFF_FILE,
  DAEMON_DRAINING_MESSAGE,
  TAKEOVER_NONCE_ENV,
  extTimeoutError,
  USER_HELD_MESSAGE,
} from "../../dist/test-exports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(here, "../../dist/index.js");

// ─── pure helpers ────────────────────────────────────────────────────

test("chrome keeps its own tab ids; engine browsers are offset and round-trip", () => {
  const idx = new BrowserIndex();
  assert.equal(idx.toGlobal("chrome", 794859228), 794859228);
  const g = idx.toGlobal("engine:agent-a", 1026411584);
  assert.ok(g >= TAB_ID_STRIDE && Number.isSafeInteger(g));
  assert.deepEqual(idx.fromGlobal(g), { key: "engine:agent-a", localId: 1026411584 });
  assert.deepEqual(idx.fromGlobal(794859228), { key: "chrome", localId: 794859228 });
  // Distinct agents never share an index; an unknown index has no browser.
  const other = idx.toGlobal("engine:agent-b", 5);
  assert.notEqual(Math.floor(other / TAB_ID_STRIDE), Math.floor(g / TAB_ID_STRIDE));
  assert.equal(idx.fromGlobal(7999 * TAB_ID_STRIDE + 1).key, undefined);
  // Index is a pure function of the agent id, so a fresh daemon agrees.
  assert.equal(new BrowserIndex().toGlobal("engine:agent-a", 1026411584), g);
});

test("relay query parsing keeps chrome and engine browsers apart", () => {
  assert.deepEqual(parseBrowserParam("/", "chrome"), { ok: true, key: "chrome" });
  assert.deepEqual(parseBrowserParam("/?browser=chrome", "chrome"), { ok: true, key: "chrome" });
  assert.equal(parseBrowserParam("/?browser=engine:agent-a", "chrome").ok, false);
  assert.deepEqual(parseBrowserParam("/?browser=engine:agent-a", "engine"), {
    ok: true,
    key: "engine:agent-a",
  });
  assert.equal(parseBrowserParam("/", "engine").ok, false);
  assert.equal(parseBrowserParam("/?browser=chrome", "engine").ok, false);
  assert.equal(parseBrowserParam("/?browser=engine:bad%20id", "engine").ok, false);
});

test("reachability and the auto rule", () => {
  assert.deepEqual(reachableKeys(undefined), ["chrome"]);
  assert.deepEqual(reachableKeys("agent-a"), ["chrome", "engine:agent-a"]);
  const up = (keys) => (k) => keys.includes(k);
  assert.deepEqual(resolveChoice("auto", "agent-a", up(["chrome"])), { ok: true, key: "chrome" });
  assert.deepEqual(resolveChoice("auto", "agent-a", up([])), { ok: true, key: "engine:agent-a" });
  assert.deepEqual(resolveChoice(undefined, undefined, up([])), { ok: true, key: "chrome" });
  assert.deepEqual(resolveChoice("engine", "agent-a", up(["chrome"])), { ok: true, key: "engine:agent-a" });
  assert.equal(resolveChoice("engine", undefined, up([])).ok, false);
  // open_tab show:true at auto prefers the engine browser when it is connected.
  const show = { preferEngine: true };
  assert.deepEqual(resolveChoice("auto", "agent-a", up(["chrome", "engine:agent-a"]), show), { ok: true, key: "engine:agent-a" });
  assert.deepEqual(resolveChoice("auto", "agent-a", up(["chrome"]), show), { ok: true, key: "chrome" });
  assert.deepEqual(resolveChoice("auto", undefined, up(["chrome"]), show), { ok: true, key: "chrome" });
  assert.deepEqual(resolveChoice("chrome", "agent-a", up(["chrome", "engine:agent-a"]), show), { ok: true, key: "chrome" });
});

test("results and popup env events are translated into the global namespace", () => {
  const idx = new BrowserIndex();
  const off = idx.toGlobal("engine:agent-a", 0);
  const created = globalizeResult(idx, "engine:agent-a", "tabs_create", {
    id: 3,
    url: "u",
    title: "t",
    windowId: 1,
    active: false,
    previousActiveTab: { id: 4, title: "", url: "" },
  });
  assert.equal(created.id, off + 3);
  assert.equal(created.browser, "engine");
  assert.equal(created.previousActiveTab.id, off + 4);
  const listed = globalizeResult(idx, "chrome", "tabs_query", [{ id: 9, url: "", title: "", windowId: 1, active: true }]);
  assert.deepEqual(listed.map((t) => [t.id, t.browser]), [[9, "chrome"]]);
  assert.deepEqual(globalizeResult(idx, "engine:agent-a", "tabs_remove", { closed: 3 }), { closed: off + 3 });
  // activate_tab level "show" on an engine page answers with the global id.
  assert.deepEqual(globalizeResult(idx, "engine:agent-a", "show_tab", { shown: true, tabId: 3 }), { shown: true, tabId: off + 3 });
  assert.deepEqual(globalizeResult(idx, "engine:agent-a", "bring_to_front", { shown: true, tabId: 3 }), { shown: true, tabId: off + 3 });
  const env = globalizeEnv(idx, "engine:agent-a", {
    events: [{ kind: "popup", tabId: 5, url: "", restoredFocus: false, leased: true }, { kind: "dialog" }],
  });
  assert.equal(env.events[0].tabId, off + 5);
  assert.deepEqual(env.events[1], { kind: "dialog" });
  // A refusal naming the browser's own tab id is translated; other numbers are not.
  assert.equal(
    globalizeRefusal(idx, "engine:agent-a", "Tab 5 is not one of your pages (15, 50, 5)", 5),
    `Tab ${off + 5} is not one of your pages (15, 50, ${off + 5})`,
  );
  assert.equal(globalizeRefusal(idx, "chrome", "Tab 5 is not yours", 5), "Tab 5 is not yours");
  assert.equal(globalizeRefusal(idx, "engine:agent-a", "Tab (none) is not yours", undefined), "Tab (none) is not yours");
  assert.equal(hostMatches("app.example.com", ".example.com"), true);
  assert.equal(hostMatches("example.com", "example.com"), true);
  assert.equal(hostMatches("badexample.com", "example.com"), false);
});

// ─── live daemon ─────────────────────────────────────────────────────

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(pred, ms = 10_000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startDaemon({ dir = mkdtempSync(join(tmpdir(), "bamcp-routing-")), env = {} } = {}) {
  const relay = await freePort();
  const engineRelay = await freePort();
  assert.ok(relay !== 9223 && engineRelay !== 9224 && relay !== 9224 && engineRelay !== 9223);
  const child = spawn(process.execPath, [ENTRY, "--daemon"], {
    env: {
      ...process.env,
      BROWSER_AUTOMATION_MCP_RUNTIME_DIR: dir,
      BROWSER_AUTOMATION_MCP_RELAY_PORT: String(relay),
      BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT: String(engineRelay),
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((r) => child.once("exit", (code) => r(code)));
  const endpoint = await waitFor(() => {
    const pf = join(dir, "daemon.port");
    const tf = join(dir, "subscribe.token");
    if (!existsSync(pf) || !existsSync(tf)) return null;
    const port = Number(readFileSync(pf, "utf8"));
    const token = readFileSync(tf, "utf8").trim();
    return port && token ? { port, token } : null;
  }, 15_000, "daemon endpoint");
  // The engine relay listens asynchronously; wait until it accepts.
  await waitFor(
    () =>
      new Promise((r) => {
        const s = createConnection({ host: "127.0.0.1", port: engineRelay });
        s.once("connect", () => (s.destroy(), r(true)));
        s.once("error", () => r(false));
      }),
    10_000,
    "engine relay",
  );
  return {
    dir,
    relay,
    engineRelay,
    endpoint,
    child,
    exited,
    stderr: () => stderr,
    stop: async () => {
      if (child.exitCode === null) child.kill();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Fake extension: answers tabs_query with its own tabs; records every request.
 * `claimable` (local ids) makes it refuse a lease on any other tab, like an
 * engine-role guard. `confirmAfterMs` makes it report `engine_confirmed` that
 * long after connecting, like an engine-role guard confirming; `log` records
 * that report and every request kind, in order. `delayMs` ({kind: ms}) holds
 * the reply to that command kind that long.
 */
function fakeExtension(port, query, tabs, { claimable, confirmAfterMs, log, refuseLease, delayMs = {} } = {}) {
  const url = `ws://127.0.0.1:${port}/${query ? `?browser=${query}` : ""}`;
  const ws = new WebSocket(url, { origin: BROWSER_EXTENSION_ORIGIN });
  const requests = [];
  ws.on("message", (raw) => {
    const req = JSON.parse(String(raw));
    requests.push(req);
    log?.push(req.command.kind);
    if (claimable && req.command.kind === "indicator_state" && req.command.state.state === "leased" && !claimable.includes(req.tabId)) {
      ws.send(JSON.stringify({ id: req.id, ok: false, error: `Tab ${req.tabId} is not one of your pages`, code: "not_agent_page" }));
      return;
    }
    // `refuseLease(localTabId)` → a guard refusal code (e.g. engine_unconfirmed) or null.
    const refusal = req.command.kind === "indicator_state" && req.command.state.state === "leased" ? refuseLease?.(req.tabId) : null;
    if (refusal) {
      ws.send(JSON.stringify({ id: req.id, ok: false, error: `refused (${refusal})`, code: refusal }));
      return;
    }
    let result = { ok: true };
    if (req.command.kind === "tabs_query") result = tabs;
    else if (req.command.kind === "get_focused_tab") result = null;
    else if (req.command.kind === "evaluate") result = { tabSeen: req.tabId };
    else if (req.command.kind === "tabs_remove") result = { closed: req.command.tabId };
    else if (req.command.kind === "tabs_create")
      result = { ...(tabs[0] ?? tab(1)), url: req.command.url, previousActiveTab: null };
    const reply = () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ id: req.id, ok: true, result }));
    if (delayMs[req.command.kind]) setTimeout(reply, delayMs[req.command.kind]);
    else reply();
  });
  const opened = new Promise((resolve, reject) => {
    ws.once("open", () => {
      // Like the real extension: announce its tabs on every connect.
      for (const t of tabs) ws.send(JSON.stringify({ type: "tab_updated", tab: t }));
      if (confirmAfterMs != null)
        setTimeout(() => {
          log?.push("engine_confirmed");
          ws.send(JSON.stringify({ type: "engine_confirmed" }));
        }, confirmAfterMs);
      resolve();
    });
    ws.once("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
    ws.once("error", reject);
  });
  return { ws, requests, opened };
}

/**
 * Fake bridge: JSON-line request/response over the daemon's TCP port.
 * `pushes` collects id-less lines (daemon_closing); `closed` settles when the
 * daemon's socket closes.
 */
async function fakeBridge(endpoint, subscribeExtra = {}) {
  const sock = createConnection({ host: "127.0.0.1", port: endpoint.port });
  await new Promise((r, j) => (sock.once("connect", r), sock.once("error", j)));
  const closed = new Promise((r) => sock.once("close", r));
  sock.on("error", () => {});
  const pushes = [];
  let buf = "";
  let n = 0;
  const pending = new Map();
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (!msg.id) pushes.push(msg);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  const call = (req) =>
    new Promise((resolve) => {
      const id = `r${++n}`;
      pending.set(id, resolve);
      sock.write(JSON.stringify({ id, ...req }) + "\n");
    });
  const sub = await call({
    type: "subscribe",
    sessionId: `s-${Math.random().toString(16).slice(2)}`,
    token: endpoint.token,
    ...subscribeExtra,
  });
  return { call, sub, closed, pushes, close: () => sock.destroy() };
}

const tab = (id, url = `https://site${id}.test/`) => ({ id, url, title: `t${id}`, windowId: 1, active: false });

test("live daemon: one socket per browser, namespaced ids, per-agent reach", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());

  const chrome = fakeExtension(d.relay, "", [tab(11), tab(12)]);
  const engineA = fakeExtension(d.engineRelay, "engine:agent-a", [tab(11, "https://shared.test/a"), tab(12)], { claimable: [11] });
  const engineB = fakeExtension(d.engineRelay, "engine:agent-b", [tab(21)]);
  await Promise.all([chrome.opened, engineA.opened, engineB.opened]);

  // Wrong relay for the browser kind is refused at the upgrade.
  await assert.rejects(fakeExtension(d.relay, "engine:agent-a", []).opened, /refused 400/);
  await assert.rejects(fakeExtension(d.engineRelay, "", []).opened, /refused 400/);

  const bridgeA = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: "agent-a" });
  t.after(() => bridgeA.close());
  assert.equal(bridgeA.sub.ok, true);
  assert.equal(bridgeA.sub.result.protocolVersion, DAEMON_PROTOCOL_VERSION);

  // Merged list: chrome + agent A's engine browser, tagged; never agent B's.
  const merged = await bridgeA.call({ type: "list_tabs" });
  assert.equal(merged.ok, true);
  const byBrowser = merged.result.map((x) => [x.browser, x.id]);
  const engineIds = merged.result.filter((x) => x.browser === "engine").map((x) => x.id);
  assert.deepEqual(byBrowser.filter(([b]) => b === "chrome"), [["chrome", 11], ["chrome", 12]]);
  assert.equal(engineIds.length, 2);
  const tabA = engineIds[0];
  assert.ok(tabA > TAB_ID_STRIDE);
  assert.equal(tabA % TAB_ID_STRIDE, 11, "same local id as a chrome tab, distinct global id");

  // Explicit browser filter.
  const onlyEngine = await bridgeA.call({ type: "list_tabs", browser: "engine" });
  assert.deepEqual(onlyEngine.result.map((x) => x.id), engineIds);

  // Claim + exec route to agent A's socket with the LOCAL id.
  assert.equal((await bridgeA.call({ type: "switch_tab", tabId: tabA })).ok, true);
  const ex = await bridgeA.call({
    type: "exec",
    tabId: tabA,
    command: { kind: "evaluate", expression: "1" },
  });
  assert.equal(ex.ok, true);
  assert.deepEqual(ex.result, { tabSeen: 11 });
  assert.ok(engineA.requests.some((r) => r.command.kind === "evaluate" && r.tabId === 11));
  assert.ok(!chrome.requests.some((r) => r.command.kind === "evaluate"));
  // The claim's indicator went to agent A's browser only.
  await waitFor(() => engineA.requests.some((r) => r.command.kind === "indicator_state" && r.tabId === 11));
  assert.ok(!chrome.requests.some((r) => r.command.kind === "indicator_state"));

  // Lease-free cookie read goes to the engine browser for a held engine host.
  const ck = await bridgeA.call({ type: "cookies", filter: { url: "https://shared.test/x" } });
  assert.equal(ck.ok, true);
  assert.ok(engineA.requests.some((r) => r.command.kind === "cookies"));
  // …and to chrome for any other host.
  await bridgeA.call({ type: "cookies", filter: { url: "https://elsewhere.test/" } });
  assert.ok(chrome.requests.some((r) => r.command.kind === "cookies"));

  // An engine page the guard refuses (not claimable, or no such tab) is never
  // claimed: the claim itself fails with not_agent_page and holds no lease.
  const off = tabA - 11;
  for (const refusedTab of [off + 12, off + 999]) {
    const r = await bridgeA.call({ type: "switch_tab", tabId: refusedTab });
    assert.equal(r.ok, false);
    assert.equal(r.kind, "not_agent_page");
    // The refusal names the global id the agent uses, never the browser's own.
    assert.equal(r.error, `Tab ${refusedTab} is not one of your pages`);
    const after = await bridgeA.call({ type: "exec", tabId: refusedTab, command: { kind: "evaluate", expression: "1" } });
    assert.equal(after.error, "lease_required", "the refused claim left no lease");
  }
  const listedAfter = await bridgeA.call({ type: "list_tabs", browser: "engine" });
  assert.equal(listedAfter.result.find((x) => x.id === off + 12).leasedBy, undefined);

  // Agent B's engine tab is out of agent A's reach: refused before any hop.
  const tabB = new BrowserIndex().toGlobal("engine:agent-b", 21);
  const denied = await bridgeA.call({ type: "switch_tab", tabId: tabB });
  assert.equal(denied.ok, false);
  assert.equal(denied.kind, "not_agent_page");
  assert.equal((await bridgeA.call({ type: "exec", tabId: tabB, command: { kind: "evaluate", expression: "1" } })).kind, "not_agent_page");
  assert.equal(engineB.requests.filter((r) => r.command.kind !== "tabs_query").length, 0);

  // Closing an engine page goes to its own browser with the local id, never to
  // chrome (which has a tab 11 of its own).
  const closed = await bridgeA.call({ type: "close_tab", tabId: tabA });
  assert.equal(closed.ok, true);
  assert.deepEqual(closed.result, { closed: tabA });
  assert.ok(engineA.requests.some((r) => r.command.kind === "tabs_remove" && r.command.tabId === 11));
  assert.ok(!chrome.requests.some((r) => r.command.kind === "tabs_remove"));

  // A pre-version bridge (no version, no agent id) sees exactly chrome.
  const oldBridge = await fakeBridge(d.endpoint);
  t.after(() => oldBridge.close());
  assert.equal(oldBridge.sub.ok, true);
  const oldList = await oldBridge.call({ type: "list_tabs" });
  assert.deepEqual(oldList.result.map((x) => x.id), [11, 12]);
  assert.equal((await oldBridge.call({ type: "switch_tab", tabId: tabA })).kind, "not_agent_page");

  // Per-browser disconnect: agent A's engine browser goes away, chrome stays.
  engineA.ws.close();
  await waitFor(async () => {
    const r = await bridgeA.call({ type: "list_tabs", browser: "engine" });
    return !r.ok && /engine browser not connected/.test(r.error) && r.kind === "extension_disconnected" ? r : null;
  });
  const stillChrome = await bridgeA.call({ type: "list_tabs", browser: "chrome" });
  assert.equal(stillChrome.ok, true);
  // auto with chrome up stays on chrome.
  const auto = await bridgeA.call({ type: "list_tabs", browser: "auto" });
  assert.deepEqual(auto.result.map((x) => x.browser), ["chrome", "chrome"]);

  // Replace-on-reconnect is per browser: a second chrome socket replaces the
  // first without touching agent B's.
  const chrome2 = fakeExtension(d.relay, "chrome", [tab(13)]);
  await chrome2.opened;
  await waitFor(() => chrome.ws.readyState === WebSocket.CLOSED, 5000, "old chrome socket replaced");
  assert.equal(engineB.ws.readyState, WebSocket.OPEN);
  chrome2.ws.close();
  engineB.ws.close();
});

test("live daemon: shutdown is honoured only from a strictly newer bridge", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());

  const same = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION });
  const refused = await same.call({ type: "shutdown", reason: "test" });
  assert.equal(refused.ok, false);
  assert.equal(refused.kind, "shutdown_refused");
  const old = await fakeBridge(d.endpoint);
  assert.equal((await old.call({ type: "shutdown" })).kind, "shutdown_refused");
  assert.equal(d.child.exitCode, null, "daemon still running");

  const newer = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION + 1 });
  const ok = await newer.call({ type: "shutdown", reason: "test upgrade" });
  assert.equal(ok.ok, true);
  assert.equal(await d.exited, 0);
  assert.equal(existsSync(join(d.dir, "daemon.port")), false, "endpoint files removed on shutdown");
  same.close();
  old.close();
  newer.close();
});

/** Run `fn` with the relay env pointed at the test daemon's ports (never 9223/9224). */
async function withRelayEnv(d, fn) {
  const saved = {
    relay: process.env.BROWSER_AUTOMATION_MCP_RELAY_PORT,
    engine: process.env.BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT,
  };
  process.env.BROWSER_AUTOMATION_MCP_RELAY_PORT = String(d.relay);
  process.env.BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT = String(d.engineRelay);
  try {
    return await fn();
  } finally {
    if (saved.relay === undefined) delete process.env.BROWSER_AUTOMATION_MCP_RELAY_PORT;
    else process.env.BROWSER_AUTOMATION_MCP_RELAY_PORT = saved.relay;
    if (saved.engine === undefined) delete process.env.BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT;
    else process.env.BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT = saved.engine;
  }
}

/**
 * A daemon spawned by the code under test ends itself once its last
 * subscribed bridge has left (the last-bridge rule): wait for that.
 */
async function stopSpawned(dir) {
  await waitFor(() => !existsSync(join(dir, "daemon.port")), 5000, "spawned daemon exit");
  assert.ok(journalEvents(dir).some((e) => e.event === "daemon_exit" && e.reason === "no bridges"));
}

test("live daemon: replaceDaemon holds the lock; an old-build bridge reconnecting meanwhile waits and joins the new daemon", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const { replaceDaemon, ensureDaemon } = await import("../../dist/test-exports.mjs");
  await withRelayEnv(d, async () => {
    const newer = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION + 1 });
    let lockDuringShutdown = false;
    let oldBridgeRecovery;
    let oldRuleWaits = false;
    const fresh = await replaceDaemon(d.dir, ENTRY, d.endpoint, async (takeoverNonce) => {
      lockDuringShutdown = existsSync(join(d.dir, "daemon.lock"));
      const r = await newer.call({ type: "shutdown", reason: "test", takeoverNonce });
      if (!r.ok) throw new Error(r.error);
      // Bridges lose their socket as the old daemon exits and run the
      // ensureDaemon recovery — while we hold the lock. An old-build bridge
      // reads the lock's first token as a timestamp with a 30 s TTL.
      oldBridgeRecovery = newer.closed.then(() => {
        oldRuleWaits = Date.now() - parseInt(readFileSync(join(d.dir, "daemon.lock"), "utf8"), 10) < 30_000;
        return ensureDaemon(d.dir, ENTRY);
      });
      return { closed: newer.closed };
    });
    newer.close();
    assert.equal(lockDuringShutdown, true, "lock taken before the shutdown request");
    assert.equal(oldRuleWaits, true, "an old-build bridge's age rule also waits");
    assert.equal(await d.exited, 0);
    assert.equal(existsSync(join(d.dir, "daemon.lock")), false, "lock released once the new daemon is up");
    assert.notEqual(fresh.port, d.endpoint.port);
    const recovered = await oldBridgeRecovery;
    assert.deepEqual(recovered, fresh, "the old bridge waited on the lock and joined the new daemon");
    const b = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION });
    assert.equal(b.sub.result.protocolVersion, DAEMON_PROTOCOL_VERSION);
    const old = await fakeBridge(recovered);
    assert.equal(old.sub.ok, true, "an old-build bridge subscribes to the new daemon unchanged");
    b.close();
    old.close();
    const journal = readFileSync(join(d.dir, "liveness.jsonl"), "utf8");
    assert.match(journal, /"event":"daemon_takeover"[^\n]*"from":"older_version"/);
    await stopSpawned(d.dir);
  });
});

test("replaceDaemon: an old daemon that closes the connection but keeps listening is left running, endpoint restored, lock released", async (t) => {
  const { replaceDaemon } = await import("../../dist/test-exports.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bamcp-stuck-"));
  const srv = createServer(() => {});
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => (srv.close(), rmSync(dir, { recursive: true, force: true })));
  const ep = { port: srv.address().port, token: "tok" };
  writeFileSync(join(dir, "daemon.port"), String(ep.port));
  writeFileSync(join(dir, "subscribe.token"), ep.token);
  // Accepted, and the requester's connection closed at once — yet the port still listens.
  await assert.rejects(
    replaceDaemon(dir, ENTRY, ep, async () => ({ closed: Promise.resolve() })),
    /still listens; it was left running/,
  );
  assert.equal(existsSync(join(dir, "daemon.lock")), false, "lock released");
  assert.equal(readFileSync(join(dir, "daemon.port"), "utf8"), String(ep.port), "endpoint restored");
});

// ─── pre-version takeover ────────────────────────────────────────────

test("OS lookup parsers find the listener and recognise a daemon command line", () => {
  const netstat = [
    "Active Connections",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:5000         127.0.0.1:61000        ESTABLISHED     111",
    "  TCP    127.0.0.1:5000         0.0.0.0:0              ABHÖREN         222",
    "  TCP    127.0.0.1:50000        0.0.0.0:0              LISTENING       333",
  ].join("\r\n");
  assert.equal(parseNetstatListeningPid(netstat, 5000), 222, "listener by address, state word localized");
  assert.equal(parseNetstatListeningPid(netstat, 5001), null);
  assert.equal(parseLsofPid("4242\n"), 4242);
  assert.equal(parseLsofPid("1\n2\n"), null, "ambiguous → no pid");
  assert.equal(parseLsofPid(""), null);
  const ss = 'LISTEN 0 511 127.0.0.1:5000 0.0.0.0:* users:(("node",pid=777,fd=21))\nLISTEN 0 511 127.0.0.1:50000 0.0.0.0:* users:(("x",pid=9,fd=1))';
  assert.equal(parseSsListeningPid(ss, 5000), 777);
  assert.equal(parseSsListeningPid(ss, 6000), null);
  assert.equal(looksLikeDaemonCommandLine('"C:\\node.exe" C:\\x\\dist\\index.js --daemon'), true);
  assert.equal(looksLikeDaemonCommandLine("host.exe run-mcp browser-automation-mcp --daemon"), true);
  assert.equal(looksLikeDaemonCommandLine("node index.js --daemonize"), false);
  assert.equal(looksLikeDaemonCommandLine(null), false);
});

/** A stand-in pre-version daemon: a node process listening on a free port, args as given. */
async function fakeOldDaemon(extraArgs) {
  const script =
    'const s=require("net").createServer(c=>c.on("data",()=>{}));s.listen(0,"127.0.0.1",()=>console.log(s.address().port));';
  const child = spawn(process.execPath, ["-e", script, "--", ...extraArgs], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise((r) => child.once("exit", (code, sig) => r(sig ?? code)));
  const port = await new Promise((r) => child.stdout.once("data", (dta) => r(Number(String(dta).trim()))));
  return { child, port, exited };
}

test("pre-version takeover: OS-verified daemon on the port is stopped and replaced, and journalled", async (t) => {
  const d = await startDaemon(); // only for its free relay ports; stopped first
  const relayPorts = { relay: d.relay, engineRelay: d.engineRelay };
  await d.stop();
  const dir = mkdtempSync(join(tmpdir(), "bamcp-takeover-"));
  const old = await fakeOldDaemon(["--daemon"]);
  t.after(() => {
    if (old.child.exitCode === null) old.child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const ep = { port: old.port, token: "old-token" };
  writeFileSync(join(dir, "daemon.port"), String(ep.port));
  writeFileSync(join(dir, "subscribe.token"), ep.token);
  const { takeOverPreVersionDaemon } = await import("../../dist/test-exports.mjs");
  await withRelayEnv(relayPorts, async () => {
    const fresh = await takeOverPreVersionDaemon(dir, ENTRY, ep);
    await old.exited;
    assert.notEqual(old.child.exitCode, 0, "old daemon was terminated");
    assert.notEqual(fresh.port, ep.port);
    const b = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION });
    assert.equal(b.sub.result.protocolVersion, DAEMON_PROTOCOL_VERSION);
    b.close();
    const journal = readFileSync(join(dir, "liveness.jsonl"), "utf8");
    assert.match(journal, new RegExp(`"event":"daemon_takeover"[^\\n]*"from":"pre_version"[^\\n]*"oldPid":${old.child.pid}`));
    await stopSpawned(dir);
  });
});

test("pre-version takeover: a listener without --daemon is left alone, endpoint restored, lock released", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bamcp-takeover-no-"));
  const other = await fakeOldDaemon(["--not-a-daemon"]);
  t.after(() => {
    other.child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const ep = { port: other.port, token: "tok" };
  writeFileSync(join(dir, "daemon.port"), String(ep.port));
  writeFileSync(join(dir, "subscribe.token"), ep.token);
  const { takeOverPreVersionDaemon } = await import("../../dist/test-exports.mjs");
  await assert.rejects(takeOverPreVersionDaemon(dir, ENTRY, ep), /left running: .*does not run with --daemon/);
  assert.equal(other.child.exitCode, null, "process untouched");
  assert.equal(readFileSync(join(dir, "daemon.port"), "utf8"), String(ep.port));
  assert.equal(readFileSync(join(dir, "subscribe.token"), "utf8"), ep.token);
  assert.equal(existsSync(join(dir, "daemon.lock")), false);
  // A failed lookup is treated the same way.
  await assert.rejects(
    takeOverPreVersionDaemon(dir, ENTRY, ep, {
      findListeningPid: async () => null,
      commandLineOf: async () => assert.fail("not reached"),
    }),
    /no process found listening/,
  );
  assert.equal(existsSync(join(dir, "daemon.port")), true);
});

test("server instructions mention the two browsers only with a host browser identity", () => {
  assert.equal(serverInstructions(false), SERVER_INSTRUCTIONS);
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /engine/);
  assert.match(serverInstructions(true), /Two browsers: "user"/);
  // The daemon's key for the user's browser is never an agent-facing name.
  assert.doesNotMatch(serverInstructions(true), /"chrome"/);
});

// ─── host browser wake (BROWSER_AUTOMATION_MCP_HOST_WAKE_URL) ────────

test("wake targeting: only calls that would land on the host browser qualify", async () => {
  const { mayTargetEngine, targetsEngine } = await import("../../dist/test-exports.mjs");
  // A default list never wakes, whatever is connected.
  assert.equal(mayTargetEngine({ type: "list_tabs" }), false);
  assert.equal(targetsEngine({ type: "list_tabs" }, false), false);
  assert.equal(targetsEngine({ type: "list_tabs", browser: "chrome" }, false), false);
  assert.equal(targetsEngine({ type: "list_tabs", browser: "engine" }, true), true);
  // open_tab: explicit engine; auto with show:true; auto with chrome down.
  const open = (extra) => ({ type: "open_tab", url: "https://a.test/", ...extra });
  assert.equal(targetsEngine(open({ browser: "engine" }), true), true);
  assert.equal(targetsEngine(open({ browser: "chrome", show: true }), false), false);
  assert.equal(targetsEngine(open({ browser: "auto" }), true), false);
  assert.equal(targetsEngine(open({ browser: "auto", show: true }), true), true);
  assert.equal(targetsEngine(open({ browser: "auto" }), false), true);
  // Lease-free data reads and tab-bound calls never wake.
  assert.equal(mayTargetEngine({ type: "fetch", req: { url: "https://a.test/" } }), false);
  assert.equal(mayTargetEngine({ type: "cookies", filter: { url: "https://a.test/" } }), false);
  assert.equal(mayTargetEngine({ type: "switch_tab", tabId: 5 * TAB_ID_STRIDE + 1 }), false);
});

test("live daemon: the host browser is woken on demand, waited for, and failures are plain", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const { DaemonClient, HOST_BROWSER_START_LIMIT_MS } = await import("../../dist/test-exports.mjs");
  assert.ok(HOST_BROWSER_START_LIMIT_MS >= 10_000, "one stated limit, long enough for a cold browser start");

  // A stand-in host wake route: POST /wake/<id> runs that id's behaviour.
  const posts = new Map();
  const behaviour = new Map();
  const extensions = [];
  const host = createHttpServer((req, res) => {
    const id = decodeURIComponent(req.url.split("/").pop());
    posts.set(id, (posts.get(id) ?? 0) + 1);
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, undefined, "no auth header");
    Promise.resolve(behaviour.get(id)?.(res)).catch((e) => {
      res.writeHead(500).end(String(e));
    });
  });
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  t.after(() => {
    for (const x of extensions) x.ws.close();
    host.close();
  });
  const wakeUrl = (id) => `http://127.0.0.1:${host.address().port}/wake/${id}`;
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  /** The host starts its browser: the engine extension connects, then confirms. */
  const startsBrowser = (id, { confirmAfterMs = 200, log, delayMs = 0 } = {}) => async (res) => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const ext = fakeExtension(d.engineRelay, `engine:${id}`, [tab(31)], { confirmAfterMs, log });
    extensions.push(ext);
    await ext.opened;
    json(res, 200, { browser: "started" });
  };
  const clients = [];
  t.after(() => clients.forEach((c) => c.close()));
  const client = async (id, opts = {}) => {
    const c = new DaemonClient(d.endpoint, "agent", async () => d.endpoint, { hostBrowserId: id, ...opts });
    await c.connect();
    clients.push(c);
    return c;
  };

  await t.test("default list_tabs never wakes, even with no browser connected", async () => {
    const c = await client("wake-list", { hostWakeUrl: wakeUrl("wake-list") });
    await assert.rejects(c.send({ type: "list_tabs" }), /extension not connected/);
    assert.equal(posts.get("wake-list"), undefined);
  });

  // The user's Chrome is up from here on.
  const chrome = fakeExtension(d.relay, "", [tab(11)]);
  extensions.push(chrome);
  await chrome.opened;

  await t.test("no wake URL: today's behaviour exactly", async () => {
    behaviour.set("wake-none", startsBrowser("wake-none"));
    const c = await client("wake-none");
    await assert.rejects(
      c.send({ type: "open_tab", url: "https://a.test/", browser: "engine" }),
      /engine browser not connected/,
    );
    assert.equal(posts.get("wake-none"), undefined);
    const listed = await c.send({ type: "list_tabs" });
    assert.deepEqual(listed.map((x) => x.browser), ["user"]);
  });

  await t.test("an explicit engine call wakes the host browser, waits until it is confirmed, then succeeds", async () => {
    const log = [];
    behaviour.set("wake-go", startsBrowser("wake-go", { confirmAfterMs: 300, log }));
    const c = await client("wake-go", { hostWakeUrl: wakeUrl("wake-go") });
    // Default list: the user's browser only, no wake.
    assert.deepEqual((await c.send({ type: "list_tabs" })).map((x) => x.browser), ["user"]);
    assert.equal(posts.get("wake-go"), undefined);
    const opened = await c.send({ type: "open_tab", url: "https://a.test/", browser: "engine" });
    assert.equal(opened.browser, "engine");
    assert.equal(posts.get("wake-go"), 1);
    assert.ok(log.indexOf("engine_confirmed") >= 0, "the browser confirmed");
    assert.ok(log.indexOf("engine_confirmed") < log.indexOf("tabs_create"), "the call waited for confirmation");
    // Now running: no second wake.
    await c.send({ type: "list_tabs", browser: "engine" });
    assert.equal(posts.get("wake-go"), 1);
  });

  await t.test("auto with show:true wakes the host browser even while Chrome is connected", async () => {
    behaviour.set("wake-show", startsBrowser("wake-show"));
    const c = await client("wake-show", { hostWakeUrl: wakeUrl("wake-show") });
    // auto without show stays on the connected Chrome and wakes nothing.
    assert.equal((await c.send({ type: "open_tab", url: "https://a.test/", browser: "auto" })).browser, "user");
    assert.equal(posts.get("wake-show"), undefined);
    const shown = await c.send({ type: "open_tab", url: "https://a.test/", browser: "auto", show: true });
    assert.equal(shown.browser, "engine");
    assert.equal(posts.get("wake-show"), 1);
  });

  await t.test("concurrent calls share one wake", async () => {
    behaviour.set("wake-many", startsBrowser("wake-many", { delayMs: 200, confirmAfterMs: 100 }));
    const a = await client("wake-many", { hostWakeUrl: wakeUrl("wake-many") });
    const b = await client("wake-many", { hostWakeUrl: wakeUrl("wake-many") });
    const results = await Promise.all([
      a.send({ type: "list_tabs", browser: "engine" }),
      a.send({ type: "list_tabs", browser: "engine" }),
      b.send({ type: "open_tab", url: "https://a.test/", browser: "engine" }),
    ]);
    assert.equal(posts.get("wake-many"), 1);
    assert.equal(results[0][0].browser, "engine");
    assert.equal(results[2].browser, "engine");
  });

  await t.test("a browser that never becomes ready gives one plain error at the limit", async () => {
    // Answers "running" but no extension ever connects…
    behaviour.set("wake-never", (res) => json(res, 200, { browser: "running" }));
    const c = await client("wake-never", { hostWakeUrl: wakeUrl("wake-never"), wakeLimitMs: 400 });
    const started = Date.now();
    const err = await c.send({ type: "open_tab", url: "https://a.test/", browser: "engine" }).catch((e) => e);
    assert.match(err.message, /host application's browser started but did not connect and become ready within/);
    assert.match(err.message, /retry the call; if it keeps failing, ask the user to check the host application/);
    assert.equal(err.kind, undefined, "a plain error");
    assert.ok(Date.now() - started < 3000, "bounded by the limit");
    assert.equal(posts.get("wake-never"), 1);
    // …and one that connects but is never confirmed is not ready either.
    behaviour.set("wake-unconfirmed", startsBrowser("wake-unconfirmed", { confirmAfterMs: null }));
    const u = await client("wake-unconfirmed", { hostWakeUrl: wakeUrl("wake-unconfirmed"), wakeLimitMs: 400 });
    await assert.rejects(
      u.send({ type: "list_tabs", browser: "engine" }),
      /host application's browser started but did not connect and become ready within/,
    );
    // A host that never answers the start: the browser did not start.
    behaviour.set("wake-silent", () => new Promise(() => {}));
    const silent = await client("wake-silent", { hostWakeUrl: wakeUrl("wake-silent"), wakeLimitMs: 400 });
    await assert.rejects(
      silent.send({ type: "list_tabs", browser: "engine" }),
      /host application's browser did not start within .*retry the call/,
    );
  });

  await t.test("connected but unconfirmed: the call waits for confirmation without a wake POST", async () => {
    const log = [];
    // Already running (connected), confirms a moment later.
    const ext = fakeExtension(d.engineRelay, "engine:wake-pending", [tab(41)], { confirmAfterMs: 300, log });
    extensions.push(ext);
    await ext.opened;
    behaviour.set("wake-pending", (res) => json(res, 500, { error: "must not be called" }));
    const c = await client("wake-pending", { hostWakeUrl: wakeUrl("wake-pending") });
    const opened = await c.send({ type: "open_tab", url: "https://a.test/", browser: "engine" });
    assert.equal(opened.browser, "engine");
    assert.equal(posts.get("wake-pending"), undefined, "no wake POST for a running browser");
    assert.ok(log.indexOf("engine_confirmed") < log.indexOf("tabs_create"), "the call waited for confirmation");
    // One that never confirms fails at the same single limit, still without a POST.
    const stuck = fakeExtension(d.engineRelay, "engine:wake-stuck", [tab(42)]);
    extensions.push(stuck);
    await stuck.opened;
    const u = await client("wake-stuck", { hostWakeUrl: wakeUrl("wake-stuck"), wakeLimitMs: 400 });
    const started = Date.now();
    const err = await u.send({ type: "list_tabs", browser: "engine" }).catch((e) => e);
    // It is running, so the error says so rather than "did not start".
    assert.match(err.message, /^the host application's browser is running but did not connect and become ready within \d+s — retry the call/);
    assert.ok(Date.now() - started < 3000, "bounded by the limit");
    assert.equal(posts.get("wake-stuck"), undefined);
  });

  await t.test("a 503 from the host becomes one plain error carrying its message", async () => {
    behaviour.set("wake-off", (res) =>
      json(res, 503, { error: "The headless browser is disabled.", code: "conflict", detail: { reason: "x" } }),
    );
    const c = await client("wake-off", { hostWakeUrl: wakeUrl("wake-off") });
    const err = await c.send({ type: "list_tabs", browser: "engine" }).catch((e) => e);
    assert.equal(
      err.message,
      "the host application cannot start its browser: The headless browser is disabled. Ask the user to check the host application.",
    );
    assert.equal(err.kind, undefined);
    assert.equal(posts.get("wake-off"), 1);
    behaviour.set("wake-later", (res) =>
      json(res, 503, { error: "The headless browser is backing off; retry shortly.", code: "retry_later" }, { "Retry-After": "7" }),
    );
    const l = await client("wake-later", { hostWakeUrl: wakeUrl("wake-later") });
    await assert.rejects(
      l.send({ type: "open_tab", url: "https://a.test/", browser: "engine" }),
      /cannot start its browser right now: The headless browser is backing off; retry shortly\. Retry in 7s\./,
    );
  });
});

// ─── engine confirmation as state; unknown extension messages ───────

test("live daemon: engine confirmation is state — from hello, for the current socket, answered at once", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const journal = () => readFileSync(join(d.dir, "liveness.jsonl"), "utf8");
  /** A raw engine extension that sends exactly what it is told. */
  const rawExt = async (id) => {
    const ws = new WebSocket(`ws://127.0.0.1:${d.engineRelay}/?browser=engine:${id}`, { origin: BROWSER_EXTENSION_ORIGIN });
    await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
    t.after(() => ws.close());
    return { ws, send: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)) };
  };
  const bridge = async (id) => {
    const b = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: id });
    t.after(() => b.close());
    return b;
  };

  await t.test("a hello carrying engineConfirmed:true makes the browser ready with no separate event", async () => {
    const ext = await rawExt("st-hello");
    ext.send({ type: "hello", version: "x", swStartedAt: 1, engineConfirmed: true, realm: "r1" });
    const b = await bridge("st-hello");
    const started = Date.now();
    const r = await b.call({ type: "await_engine", timeoutMs: 5000 });
    assert.deepEqual(r.result, { ready: true });
    assert.ok(Date.now() - started < 1000, "answered from state, not a wait");
    assert.match(journal(), /"event":"ext_hello","browser":"engine:st-hello"[^\n]*"engineConfirmed":true[^\n]*"realm":"r1"/);
    assert.match(journal(), /"event":"engine_confirmed","browser":"engine:st-hello","via":"hello"/);
  });

  await t.test("engineConfirmed:false is not ready; the later event releases a parked waiter", async () => {
    const ext = await rawExt("st-later");
    ext.send({ type: "hello", version: "x", engineConfirmed: false });
    const b = await bridge("st-later");
    const short = await b.call({ type: "await_engine", timeoutMs: 300 });
    assert.equal(short.ok, false);
    assert.equal(short.kind, "engine_wait_timeout");
    const waiting = b.call({ type: "await_engine", timeoutMs: 5000 });
    setTimeout(() => ext.send({ type: "engine_confirmed" }), 150);
    assert.deepEqual((await waiting).result, { ready: true });
  });

  await t.test("a waiter arriving after confirmation resolves at once (an old extension: event only)", async () => {
    const ext = await rawExt("st-after");
    ext.send({ type: "hello", version: "x" });
    ext.send({ type: "engine_confirmed" });
    await waitFor(() => /"event":"engine_confirmed","browser":"engine:st-after","via":"event"/.test(journal()), 5000, "confirmation journalled");
    const b = await bridge("st-after");
    const started = Date.now();
    assert.deepEqual((await b.call({ type: "await_engine", timeoutMs: 5000 })).result, { ready: true });
    assert.ok(Date.now() - started < 1000);
    // Repeats are idempotent: journalled once.
    ext.send({ type: "engine_confirmed" });
    ext.send({ type: "hello", version: "x", engineConfirmed: true });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(journal().match(/"event":"engine_confirmed","browser":"engine:st-after"/g).length, 1);
  });

  await t.test("a replaced socket's late confirmation does not mark the new socket", async () => {
    const old = await rawExt("st-repl");
    const fresh = await rawExt("st-repl"); // replaces `old`
    fresh.send({ type: "hello", version: "x", engineConfirmed: false });
    // The daemon closes the replaced socket; anything it still says is ignored.
    try {
      old.send({ type: "engine_confirmed" });
    } catch {}
    const b = await bridge("st-repl");
    const r = await b.call({ type: "await_engine", timeoutMs: 300 });
    assert.equal(r.kind, "engine_wait_timeout");
    // Closing the current socket forgets confirmation for the next one.
    fresh.send({ type: "engine_confirmed" });
    assert.deepEqual((await b.call({ type: "await_engine", timeoutMs: 2000 })).result, { ready: true });
    fresh.ws.close();
    await waitFor(async () => !(await b.call({ type: "browser_state" })).result.engine, 5000, "socket gone");
    const next = await rawExt("st-repl");
    next.send({ type: "hello", version: "x" });
    assert.equal((await b.call({ type: "await_engine", timeoutMs: 300 })).kind, "engine_wait_timeout");
  });

  await t.test("unknown extension messages are journalled, rate-limited, never acted on", async () => {
    const ext = await rawExt("st-unknown");
    for (let i = 0; i < 12; i++) ext.send({ type: "engine_ready_v9", n: i });
    ext.send("not json");
    ext.send({ no: "type" });
    await waitFor(() => /"type":"\(no type\)"/.test(journal()), 5000, "unknown messages journalled");
    const lines = journal().split("\n").filter((l) => l.includes('"event":"ext_unknown_message"'));
    const typed = lines.filter((l) => l.includes('"type":"engine_ready_v9"'));
    assert.deepEqual(typed.map((l) => JSON.parse(l).count), [1, 10], "1st and 10th only");
    assert.match(typed[0], /"browser":"engine:st-unknown"/);
    assert.match(typed[0], /"sample":"\{\\"type\\":\\"engine_ready_v9\\"/);
    assert.ok(lines.some((l) => l.includes('"type":"(unparseable)"')));
    const b = await bridge("st-unknown");
    assert.equal((await b.call({ type: "await_engine", timeoutMs: 200 })).kind, "engine_wait_timeout");
  });
});

test("bridge on an older daemon without engineReady keeps the connected-means-go rule", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  // A protocol-2 daemon stand-in: browser_state has no engineReady.
  const seen = [];
  const server = createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        seen.push(req.type);
        let result = { ok: true };
        if (req.type === "subscribe") result = { ok: true, protocolVersion: 2, pid: 1 };
        else if (req.type === "browser_state") result = { chrome: true, engine: true };
        else if (req.type === "open_tab") result = { ...tab(5), browser: "engine" };
        sock.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  let posts = 0;
  const host = createHttpServer((req, res) => (posts++, res.writeHead(500).end()));
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  const endpoint = { port: server.address().port, token: "t" };
  const c = new DaemonClient(endpoint, "agent", async () => endpoint, {
    hostBrowserId: "old-daemon",
    hostWakeUrl: `http://127.0.0.1:${host.address().port}/wake`,
  });
  t.after(() => (c.close(), server.close(), host.close()));
  await c.connect();
  const opened = await c.send({ type: "open_tab", url: "https://a.test/", browser: "engine" });
  assert.equal(opened.browser, "engine");
  assert.deepEqual(seen, ["subscribe", "browser_state", "open_tab"], "no await_engine on an older daemon");
  assert.equal(posts, 0);
});

// ─── input waiting for the user to let go (engine role) ──────────────

test("deadline error: the user-held message only while the extension reports the wait", () => {
  const held = extTimeoutError(7, true);
  assert.equal(held.message, "The user held a key or button on this page for the whole call; try again.");
  assert.equal(held.message, USER_HELD_MESSAGE);
  assert.equal(held.kind, "user_held");
  assert.equal(held.hint, undefined);
  const plain = extTimeoutError(7, false);
  assert.equal(plain.message, "extension timeout");
  assert.equal(plain.kind, "extension_timeout");
  assert.match(plain.hint, /tabId 7/);
});

test("live daemon: a deadline passing while input waits on the user fails with the user-held error and cancels the wait", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${d.engineRelay}/?browser=engine:hold`, { origin: BROWSER_EXTENSION_ORIGIN });
  const received = [];
  ws.on("message", (raw) => {
    const req = JSON.parse(String(raw));
    received.push(req);
    if (req.command.kind === "evaluate") {
      // Stand-in for an input command (the daemon tracks the request, not the
      // kind): 31 waits until the deadline; 32 waited and then let go.
      ws.send(JSON.stringify({ type: "user_hold", requestId: req.id, waiting: true }));
      if (req.tabId === 32) ws.send(JSON.stringify({ type: "user_hold", requestId: req.id, waiting: false }));
      return; // never answers: the per-call deadline ends both
    }
    ws.send(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }));
  });
  await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
  t.after(() => ws.close());
  for (const id of [31, 32]) ws.send(JSON.stringify({ type: "tab_updated", tab: tab(id) }));
  ws.send(JSON.stringify({ type: "hello", version: "x", engineConfirmed: true }));
  const off = new BrowserIndex().toGlobal("engine:hold", 0);
  const run = async (local) => {
    const b = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: "hold" });
    t.after(() => b.close());
    assert.equal((await b.call({ type: "switch_tab", tabId: off + local })).ok, true);
    // evaluate with timeout 1 ms: the daemon's existing deadline is 1 ms + 5 s.
    return b.call({ type: "exec", tabId: off + local, command: { kind: "evaluate", expression: "1", timeout: 1 } });
  };
  const [held, released] = await Promise.all([run(31), run(32)]);
  assert.equal(held.ok, false);
  assert.equal(held.error, USER_HELD_MESSAGE);
  assert.equal(held.kind, "user_held");
  // The call is over, so its wait is cancelled — the input never lands late.
  const evalReq = received.find((r) => r.command.kind === "evaluate" && r.tabId === 31);
  await waitFor(() => received.some((r) => r.command.kind === "cancel_user_wait" && r.command.requestId === evalReq.id), 5000, "cancel");
  // A call that stopped waiting and then wedged is an ordinary timeout, never cancelled.
  assert.equal(released.kind, "extension_timeout");
  const otherReq = received.find((r) => r.command.kind === "evaluate" && r.tabId === 32);
  assert.ok(!received.some((r) => r.command.kind === "cancel_user_wait" && r.command.requestId === otherReq.id));
  assert.match(readFileSync(join(d.dir, "liveness.jsonl"), "utf8"), /"event":"ext_command_timeout"[^\n]*"userHeld":true/);
});

// ─── wake URL, resend policy, replacement policy ─────────────────────

test("wake URL: loopback http(s) only; an incognito open never wakes", async () => {
  const { parseWakeUrl, mayTargetEngine } = await import("../../dist/test-exports.mjs");
  const logged = [];
  const log = (m) => logged.push(m);
  for (const ok of ["http://127.0.0.1:4100/wake", "https://localhost/wake", "http://[::1]:9/w", "http://127.1.2.3/w"])
    assert.equal(parseWakeUrl(ok, log), new URL(ok).href, ok);
  for (const bad of ["http://example.test/wake", "http://10.0.0.5/wake", "ftp://127.0.0.1/w", "not a url", "http://127.0.0.1.example.test/w"])
    assert.equal(parseWakeUrl(bad, log), undefined, bad);
  assert.equal(logged.length, 5);
  assert.match(logged[0], /not a loopback http\(s\) URL/);
  assert.equal(parseWakeUrl("  ", log), undefined);
  assert.equal(logged.length, 5, "absent is not an error");
  // The engine browser has no incognito, so such an open never starts it.
  assert.equal(mayTargetEngine({ type: "open_tab", url: "https://a.test/", browser: "auto", incognito: true }), false);
  assert.equal(mayTargetEngine({ type: "open_tab", url: "https://a.test/", browser: "engine", incognito: true }), false);
});

/**
 * A stand-in daemon speaking the bridge wire. `answer(req, conn)` returns the
 * result, or "drop" to close that connection with the request unanswered
 * (`conn` counts connections from 1). Records every request type per connection.
 */
async function stubDaemon(answer) {
  const seen = [];
  let conns = 0;
  const server = createServer((sock) => {
    const conn = ++conns;
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        seen.push(`${conn}:${req.type}`);
        const result = answer(req, conn);
        if (result === "drop") {
          sock.destroy();
          return;
        }
        if (result === "bye") {
          // A draining daemon's last line: this request is never answered.
          sock.end(JSON.stringify({ type: "daemon_closing" }) + "\n");
          return;
        }
        sock.write(JSON.stringify({ id: req.id, ok: true, result }) + "\n");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = { port: server.address().port, token: "t" };
  return { endpoint, seen, close: () => server.close() };
}

test("bridge: a daemon connection lost during the host-browser wake is recovered and the call goes ahead once", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  const stub = await stubDaemon((req, conn) => {
    if (req.type === "subscribe") return { ok: true, protocolVersion: DAEMON_PROTOCOL_VERSION, pid: 1 };
    if (req.type === "browser_state") return { chrome: true, engine: true, engineReady: conn > 1 };
    if (req.type === "await_engine") return "drop"; // the daemon goes away mid-wait
    if (req.type === "open_tab") return { ...tab(5), browser: "engine" };
    return { ok: true };
  });
  const c = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint, {
    hostBrowserId: "agent-a",
    hostWakeUrl: "http://127.0.0.1:9/never-called",
  });
  t.after(() => (c.close(), stub.close()));
  await c.connect();
  const opened = await c.send({ type: "open_tab", url: "https://a.test/", browser: "engine" });
  assert.equal(opened.browser, "engine");
  assert.deepEqual(stub.seen, ["1:subscribe", "1:browser_state", "1:await_engine", "2:subscribe", "2:browser_state", "2:open_tab"]);
});

test("bridge: a request in flight when the daemon connection drops is resent only when repeating it is harmless", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  const dropped = new Set();
  // Each request type is dropped the first time it is seen, answered after.
  const stub = await stubDaemon((req) => {
    if (req.type === "subscribe") return { ok: true, protocolVersion: DAEMON_PROTOCOL_VERSION, pid: 1 };
    const key = req.type === "fetch" ? `fetch:${req.req.method}` : req.type;
    if (!dropped.has(key)) {
      dropped.add(key);
      return "drop";
    }
    if (req.type === "list_tabs") return [tab(1)];
    return { ok: true };
  });
  const c = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint);
  t.after(() => (c.close(), stub.close()));
  await c.connect();
  const count = (type) => stub.seen.filter((x) => x.endsWith(`:${type}`)).length;

  // A tab may have opened: not opened again, and the agent is told to check.
  const err = await c.send({ type: "open_tab", url: "https://a.test/" }).catch((e) => e);
  assert.equal(err.kind, "outcome_unknown");
  assert.match(err.message, /may have opened; it was not opened again\. Call browser_list_tabs/);
  assert.equal(count("open_tab"), 1, "never resent");
  // The connection itself was recovered: the next call just works, and a
  // read cut off mid-flight is resent.
  assert.deepEqual((await c.send({ type: "list_tabs" })).map((x) => x.id), [1]);
  assert.equal(count("list_tabs"), 2);
  // A POST is not repeated; a GET is.
  const post = await c.send({ type: "fetch", req: { url: "https://a.test/", method: "POST" } }).catch((e) => e);
  assert.equal(post.kind, "outcome_unknown");
  assert.match(post.message, /may have been sent; it was not sent again/);
  assert.deepEqual(await c.send({ type: "fetch", req: { url: "https://a.test/", method: "GET" } }), { ok: true });
  assert.equal(stub.seen.filter((x) => x.endsWith(":fetch")).length, 3);
});

test("bridge: only a bridge that needs a newer daemon replaces an older one", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  const stub = await stubDaemon((req) =>
    req.type === "subscribe" ? { ok: true, protocolVersion: 2, pid: 1 } : [tab(1)],
  );
  t.after(() => stub.close());
  const replaced = [];
  const replaceDaemonFn = async () => {
    replaced.push(true);
    throw new Error("test: keep the old daemon");
  };
  // Chrome only: an older versioned daemon serves it; the shared daemon (and
  // every session's leases) is left alone.
  const plain = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint, { replaceDaemonFn });
  await plain.connect();
  t.after(() => plain.close());
  assert.equal(replaced.length, 0);
  assert.equal(plain.daemonProtocolVersion, 2);
  assert.deepEqual((await plain.send({ type: "list_tabs" })).map((x) => x.id), [1]);
  // A bridge with a host browser needs the newer protocol and asks to replace it.
  const withHost = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint, {
    hostBrowserId: "agent-a",
    replaceDaemonFn,
  });
  await withHost.connect();
  t.after(() => withHost.close());
  assert.equal(replaced.length, 1);
});

// ─── engine claims undone ────────────────────────────────────────────

test("live daemon: a forced engine claim the extension refuses gives the lease back to its holder", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  let refuse = null;
  const ext = fakeExtension(d.engineRelay, "engine:agent-a", [tab(11)], { refuseLease: () => refuse });
  await ext.opened;
  t.after(() => ext.ws.close());
  const holder = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: "agent-a", agentLabel: "holder" });
  const taker = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: "agent-a", agentLabel: "taker" });
  t.after(() => (holder.close(), taker.close()));
  const tabA = new BrowserIndex().toGlobal("engine:agent-a", 11);
  assert.equal((await holder.call({ type: "switch_tab", tabId: tabA })).ok, true);

  // The worker restarted and is unconfirmed: it refuses (and parks) the takeover.
  refuse = "engine_unconfirmed";
  const before = ext.requests.length;
  const r = await taker.call({ type: "switch_tab", tabId: tabA, force: true, reason: "test" });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "engine_unconfirmed");
  // The holder still holds it: its actions go through, the taker's do not.
  assert.equal((await holder.call({ type: "exec", tabId: tabA, command: { kind: "evaluate", expression: "1" } })).ok, true);
  assert.equal((await taker.call({ type: "exec", tabId: tabA, command: { kind: "evaluate", expression: "1" } })).error, "lease_required");
  const listed = await holder.call({ type: "list_tabs", browser: "engine" });
  assert.equal(listed.result.find((x) => x.id === tabA).leasedBy.agentLabel, "holder");
  // …and the extension is told so: the holder's lease is re-sent, never released.
  await waitFor(
    () => ext.requests.slice(before).some((q) => q.command.kind === "indicator_state" && q.command.state.agentLabel === "holder"),
    5000,
    "holder's lease re-sent",
  );
  assert.ok(!ext.requests.slice(before).some((q) => q.command.kind === "indicator_state" && q.command.state.state === "released"));
});

test("live daemon: an engine claim refused while unconfirmed holds no lease and clears the parked one", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const ext = fakeExtension(d.engineRelay, "engine:agent-b", [tab(21)], { refuseLease: () => "engine_unconfirmed" });
  await ext.opened;
  t.after(() => ext.ws.close());
  const b = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: "agent-b" });
  t.after(() => b.close());
  const tabB = new BrowserIndex().toGlobal("engine:agent-b", 21);
  const r = await b.call({ type: "switch_tab", tabId: tabB });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "engine_unconfirmed");
  // The extension parked the lease while refusing it; the daemon undoes it.
  await waitFor(
    () => ext.requests.some((q) => q.tabId === 21 && q.command.kind === "indicator_state" && q.command.state.state === "released"),
    5000,
    "parked lease released",
  );
  assert.equal((await b.call({ type: "exec", tabId: tabB, command: { kind: "evaluate", expression: "1" } })).error, "lease_required");
  const listed = await b.call({ type: "list_tabs", browser: "engine" });
  assert.equal(listed.result.find((x) => x.id === tabB).leasedBy, undefined);
});

// ─── close_tab holder check ──────────────────────────────────────────

test("live daemon: close_tab on another session's tab is refused tab_leased like switch_tab, unless forced", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const ext = fakeExtension(d.relay, "", [tab(11), tab(12)]);
  await ext.opened;
  t.after(() => ext.ws.close());
  const holder = await fakeBridge(d.endpoint, { agentLabel: "holder" });
  const other = await fakeBridge(d.endpoint, { agentLabel: "other" });
  t.after(() => (holder.close(), other.close()));
  assert.equal((await holder.call({ type: "switch_tab", tabId: 11 })).ok, true);

  const claim = await other.call({ type: "switch_tab", tabId: 11 });
  const close = await other.call({ type: "close_tab", tabId: 11 });
  assert.equal(close.ok, false);
  assert.equal(close.error, "tab_leased");
  assert.equal(close.error, claim.error, "the same refusal as a claim");
  assert.equal(close.leasedBy, "holder");
  assert.equal(close.since, claim.since);
  assert.match(close.hint, /call browser_close_tab again with force:true and reason:"…" to close it anyway/);
  assert.ok(!ext.requests.some((r) => r.command.kind === "tabs_remove"), "nothing closed");
  assert.equal((await holder.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } })).ok, true);

  // The holder itself, and an unheld tab, close as before.
  assert.equal((await other.call({ type: "close_tab", tabId: 12 })).ok, true);
  // Forced (the bridge requires a reason with it): closed, and the lease is gone.
  const forced = await other.call({ type: "close_tab", tabId: 11, force: true, reason: "test" });
  assert.equal(forced.ok, true);
  assert.ok(ext.requests.some((r) => r.command.kind === "tabs_remove" && r.command.tabId === 11));
  assert.equal(
    (await holder.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } })).error,
    "lease_required",
  );
});

// ─── a browser that just dropped is waited for ───────────────────────

test("live daemon: a call that finds a browser just dropped waits for its reconnection; a deliberate close fails at once", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const b = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION });
  t.after(() => b.close());
  const first = fakeExtension(d.relay, "", [tab(11)]);
  await first.opened;
  // The worker is stopped: its socket drops without a close frame.
  first.ws.terminate();
  await waitFor(async () => (await b.call({ type: "browser_state" })).result.chrome === false, 5000, "drop seen");
  // The call waits (no sleep, no resend) and goes on the reconnection.
  const pending = b.call({ type: "list_tabs", browser: "chrome" });
  const back = fakeExtension(d.relay, "", [tab(13)]);
  await back.opened;
  const r = await pending;
  assert.equal(r.ok, true);
  assert.deepEqual(r.result.map((x) => x.id), [13]);
  // A deliberate close (close frame 1000/1005) is not expected back: at once.
  back.ws.close();
  await waitFor(async () => {
    const x = await b.call({ type: "list_tabs", browser: "chrome" });
    return !x.ok && x.kind === "extension_disconnected" ? x : null;
  }, 5000, "deliberate close fails fast");
});

// ─── default browser (BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER) ────────

test("default browser: auto, user or engine; anything else fails plainly at startup; tool text says the default", async () => {
  const { parseDefaultBrowser, registerTabTools, serverInstructions } = await import("../../dist/test-exports.mjs");
  assert.equal(parseDefaultBrowser(undefined, "a"), "auto");
  assert.equal(parseDefaultBrowser("", "a"), "auto");
  assert.equal(parseDefaultBrowser(" User ", undefined), "user");
  assert.equal(parseDefaultBrowser("engine", "a"), "engine");
  assert.throws(
    () => parseDefaultBrowser("firefox", "a"),
    /^Error: BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER="firefox" is not valid; use auto, user or engine$/,
  );
  // The daemon's key is not a setting value: the user's browser is named by whose it is.
  assert.throws(() => parseDefaultBrowser("chrome", "a"), /is not valid; use auto, user or engine$/);
  assert.throws(() => parseDefaultBrowser("engine", undefined), /needs BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID/);
  assert.match(serverInstructions(true), /default auto: the user's browser when connected/);
  assert.match(serverInstructions(true, "engine"), /\(default here: engine\)/);
  assert.match(serverInstructions(true, "user"), /default here: user — the user's own browser; if it is not connected the call fails/);

  // The open_tab handler: an omitted browser takes the default; the call's own wins.
  const make = (defaultBrowser, fail) => {
    const tools = new Map();
    const server = { registerTool: (name, def, handler) => tools.set(name, { def, handler }) };
    const sent = [];
    const daemon = {
      sessionId: "s",
      send: async (req) => {
        sent.push(req);
        if (fail) {
          const e = new Error("extension not connected");
          e.kind = "extension_disconnected";
          throw e;
        }
        return { id: 1, browser: req.browser };
      },
      takeEnv: () => undefined,
    };
    registerTabTools(server, { daemon, session: {} }, { defaultBrowser });
    return { open: tools.get("browser_open_tab"), sent };
  };
  const text = (res) => JSON.parse(res.content.at(-1).text);
  // An agent says "user"; the daemon is sent its own key for that browser, "chrome".
  for (const [def, want] of [["auto", "auto"], ["user", "chrome"], ["engine", "engine"]]) {
    const { open, sent } = make(def);
    await open.handler({ url: "https://a.test/" });
    assert.equal(sent[0].browser, want, `default ${def}`);
    await open.handler({ url: "https://a.test/", browser: "user" });
    assert.equal(sent[1].browser, "chrome", "the call's own browser wins");
  }
  const desc = (def) => make(def).open.def.inputSchema.browser.description;
  assert.match(desc("auto"), /Omit for the default, "auto"/);
  assert.match(desc("engine"), /Omit for the default here, "engine"/);
  assert.match(desc("user"), /Omit for the default here, "user" \(if the user's browser is not connected the call fails/);
  assert.doesNotMatch(desc("auto"), /"chrome"/);
  assert.deepEqual(make("auto").open.def.inputSchema.browser.unwrap().options, ["auto", "user", "engine"]);
  // Default user with the user's browser down: a plain error naming the setting; never the engine browser.
  const { open, sent } = make("user", true);
  const res = await open.handler({ url: "https://a.test/" });
  assert.equal(res.isError, true);
  assert.match(text(res).error, /The user's browser is not connected, and this server is set to open tabs there .*BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER=user/);
  assert.deepEqual(sent.map((r) => r.browser), ["chrome"], "tried the user's browser only");
});

// ─── wake joiners ────────────────────────────────────────────────────

test("wake: a caller joining a start in flight shares the one POST but keeps its own deadline and message", async (t) => {
  const { wakeHostBrowser } = await import("../../dist/test-exports.mjs");
  let posts = 0;
  let answer = null;
  const host = createHttpServer((req, res) => {
    posts++;
    answer = () => res.writeHead(200, { "content-type": "application/json" }).end('{"browser":"started"}');
  });
  await new Promise((r) => host.listen(0, "127.0.0.1", r));
  t.after(() => host.close());
  const url = `http://127.0.0.1:${host.address().port}/wake`;
  const ready = [];
  const opts = (limitMs) => ({
    hostBrowserId: "joiner",
    url,
    limitMs,
    awaitReady: async (ms) => void ready.push(ms),
  });

  // A starts; the host is slow. B joins 300 ms later with the same limit.
  const t0 = Date.now();
  const a = wakeHostBrowser(opts(600)).then(() => "ok", (e) => e);
  await waitFor(() => posts === 1, 5000, "first POST");
  await new Promise((r) => setTimeout(r, 300));
  const b = wakeHostBrowser(opts(600)).then(() => "ok", (e) => e);
  // A's own deadline passes with the start still in flight.
  const errA = await a;
  assert.match(errA.message, /did not start within 1s — retry the call/);
  assert.doesNotMatch(errA.message, /joined/);
  // B is still waiting on its own deadline; the host answers in time for it.
  answer();
  assert.equal(await b, "ok", "the joiner's own deadline, not the first caller's");
  assert.ok(Date.now() - t0 >= 600);
  assert.equal(posts, 1, "one shared wake POST");
  assert.equal(ready.length, 1, "B then waited for readiness on its own remaining time");

  // A joiner whose own deadline passes says that it joined a start in progress.
  posts = 0;
  const c = wakeHostBrowser(opts(400)).then(() => "ok", (e) => e);
  await waitFor(() => posts === 1, 5000, "second POST");
  const dj = wakeHostBrowser(opts(400)).then(() => "ok", (e) => e);
  const [errC, errD] = await Promise.all([c, dj]);
  assert.match(errC.message, /did not start within 0s — retry/);
  assert.match(errD.message, /did not start within 0s of this call, which joined a start already in progress — retry/);
  assert.equal(posts, 1);
});

// ─── data reads pinned to one browser (protocol 6) ───────────────────

test("live daemon: a named browser keeps fetch and cookies there, with no fallback", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const chrome = fakeExtension(d.relay, "", [tab(11)]);
  const engineA = fakeExtension(d.engineRelay, "engine:agent-a", [tab(11, "https://shared.test/a")], { claimable: [11] });
  await Promise.all([chrome.opened, engineA.opened]);
  const b = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, hostBrowserId: "agent-a" });
  t.after(() => b.close());
  const engineTab = (await b.call({ type: "list_tabs", browser: "engine" })).result[0].id;
  assert.equal((await b.call({ type: "switch_tab", tabId: engineTab })).ok, true);
  const kinds = (ext, kind) => ext.requests.filter((r) => r.command.kind === kind).length;
  const fetchReq = (url) => ({ url, method: "GET", credentials: "omit" });

  // Auto (no browser): the held engine host is read in the engine browser, as before.
  assert.equal((await b.call({ type: "fetch", req: fetchReq("https://shared.test/m.jpg") })).ok, true);
  assert.equal(kinds(engineA, "fetch"), 1);
  assert.equal(kinds(chrome, "fetch"), 0);
  // "chrome" wins over the held engine tab of that host, for fetch and cookies.
  assert.equal((await b.call({ type: "fetch", req: fetchReq("https://shared.test/m.jpg"), browser: "chrome" })).ok, true);
  assert.equal((await b.call({ type: "cookies", filter: { url: "https://shared.test/" }, browser: "chrome" })).ok, true);
  assert.equal(kinds(chrome, "fetch"), 1);
  assert.equal(kinds(chrome, "cookies"), 1);
  assert.equal(kinds(engineA, "fetch"), 1, "nothing more went to the engine browser");
  // "engine" goes to the engine browser even for a host it holds no tab of
  // (its own guard then decides the origin) while Chrome is connected.
  assert.equal((await b.call({ type: "cookies", filter: { url: "https://elsewhere.test/" }, browser: "engine" })).ok, true);
  assert.equal(kinds(engineA, "cookies"), 1);
  assert.equal(kinds(chrome, "cookies"), 1);

  // Chrome down: "chrome" fails extension_disconnected and nothing is sent to the
  // engine browser; with no browser the same read falls to the engine browser.
  chrome.ws.close();
  await waitFor(async () => (await b.call({ type: "browser_state" })).result.chrome === false, 5000, "chrome gone");
  const pinned = await b.call({ type: "fetch", req: fetchReq("https://other.test/m.jpg"), browser: "chrome" });
  assert.equal(pinned.ok, false);
  assert.equal(pinned.kind, "extension_disconnected");
  assert.equal(kinds(engineA, "fetch"), 1, "no fallback to the engine browser");
  assert.equal((await b.call({ type: "fetch", req: fetchReq("https://other.test/m.jpg") })).ok, true);
  assert.equal(kinds(engineA, "fetch"), 2, "auto still falls back");

  // A bridge without a host browser has no engine browser to name.
  const plain = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION });
  t.after(() => plain.close());
  const noEngine = await plain.call({ type: "cookies", filter: { url: "https://shared.test/" }, browser: "engine" });
  assert.equal(noEngine.ok, false);
  assert.match(noEngine.error, /no engine browser for this session/);
  engineA.ws.close();
});

test("bridge: a browser pin on fetch/cookies is never sent to a daemon that would ignore it", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  const stub = await stubDaemon((req) =>
    req.type === "subscribe" ? { ok: true, protocolVersion: 5, pid: 1 } : { status: 200 },
  );
  t.after(() => stub.close());
  const keep = async () => {
    throw new Error("test: keep the old daemon");
  };
  const withHost = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint, {
    hostBrowserId: "agent-a",
    replaceDaemonFn: keep,
  });
  await withHost.connect();
  t.after(() => withHost.close());
  for (const browser of ["chrome", "engine"]) {
    const err = await withHost.send({ type: "fetch", req: { url: "https://a.test/" }, browser }).catch((e) => e);
    assert.equal(err.kind, "daemon_outdated", browser);
  }
  const ck = await withHost.send({ type: "cookies", filter: { url: "https://a.test/" }, browser: "chrome" }).catch((e) => e);
  assert.equal(ck.kind, "daemon_outdated");
  assert.equal(stub.seen.filter((x) => /:(fetch|cookies)$/.test(x)).length, 0, "nothing was sent");
  // Unpinned reads still go, as before.
  assert.deepEqual(await withHost.send({ type: "fetch", req: { url: "https://a.test/" } }), { status: 200 });
  // Without a host browser every read is Chrome's, so a chrome pin is harmless on any daemon.
  const plain = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint, { replaceDaemonFn: keep });
  await plain.connect();
  t.after(() => plain.close());
  assert.deepEqual(await plain.send({ type: "fetch", req: { url: "https://a.test/" }, browser: "chrome" }), { status: 200 });
  assert.equal((await plain.send({ type: "fetch", req: { url: "https://a.test/" }, browser: "engine" }).catch((e) => e)).kind, "daemon_outdated");
});

test("fetch/cookies tools: the call's browser wins, else the server default; auto stays off the wire", async () => {
  const { registerNetTools } = await import("../../dist/test-exports.mjs");
  const make = (defaultBrowser, fail) => {
    const tools = new Map();
    const server = { registerTool: (name, def, handler) => tools.set(name, { def, handler }) };
    const sent = [];
    const daemon = {
      sessionId: "s",
      send: async (req) => {
        sent.push(req);
        if (fail) {
          const e = new Error("extension not connected");
          e.kind = "extension_disconnected";
          throw e;
        }
        return req.type === "cookies" ? [] : { status: 200, ok: true, body: "" };
      },
      takeEnv: () => undefined,
    };
    registerNetTools(server, { daemon, session: {} }, { defaultBrowser });
    return { fetch: tools.get("browser_fetch"), cookies: tools.get("browser_cookies"), sent };
  };
  // An agent says "user"; the daemon is sent its own key for that browser, "chrome".
  for (const [def, want] of [["auto", undefined], ["user", "chrome"], ["engine", "engine"]]) {
    const { fetch, cookies, sent } = make(def);
    await fetch.handler({ url: "https://a.test/", save_to_path: false });
    await cookies.handler({ url: "https://a.test/" });
    assert.deepEqual(sent.map((r) => r.browser), [want, want], `default ${def}`);
    assert.ok(sent.every((r) => def !== "auto" || !("browser" in r)), "auto is not sent");
    await fetch.handler({ url: "https://a.test/", save_to_path: false, browser: "user" });
    await cookies.handler({ url: "https://a.test/", browser: "user" });
    assert.deepEqual(sent.slice(2).map((r) => r.browser), ["chrome", "chrome"], "the call's own browser wins");
  }
  const desc = (def) => make(def).fetch.def.inputSchema.browser.description;
  assert.match(desc("auto"), /no fallback/);
  assert.match(desc("auto"), /Omit for the default, "auto"/);
  assert.match(desc("user"), /Omit for the default here, "user"/);
  assert.doesNotMatch(desc("auto"), /"chrome"/);
  // Default user with the user's browser down: a plain error naming the setting.
  const down = make("user", true);
  const res = await down.fetch.handler({ url: "https://a.test/", save_to_path: false });
  assert.equal(res.isError, true);
  assert.match(JSON.parse(res.content.at(-1).text).error, /this server is set to use it when a call names no browser/);
  assert.match(serverInstructions(true), /browser_fetch and browser_cookies take the same `browser`/);
});

// ─── takeover drain (protocol 7) ─────────────────────────────────────

const NEWER = DAEMON_PROTOCOL_VERSION + 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kinds = (ext, kind) => ext.requests.filter((r) => r.command.kind === kind).length;

test("live daemon: a takeover drain lets a call in flight finish with its real result, refuses new ones plainly, and exits after it", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const chrome = fakeExtension(d.relay, "", [tab(11)], { delayMs: { evaluate: 1200 } });
  await chrome.opened;
  const a = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-a", agentLabel: "A" });
  assert.equal((await a.call({ type: "switch_tab", tabId: 11 })).ok, true);
  let answeredAt = 0;
  const inFlight = a
    .call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } })
    .then((r) => ((answeredAt = Date.now()), r));
  await waitFor(() => kinds(chrome, "evaluate") === 1, 5000, "exec reached the extension");

  const newer = await fakeBridge(d.endpoint, { protocolVersion: NEWER });
  const nonce = "n".repeat(32);
  const ok = await newer.call({ type: "shutdown", reason: "test", takeoverNonce: nonce });
  assert.equal(ok.ok, true);
  assert.equal(ok.result.draining, true);
  assert.equal(d.child.exitCode, null, "still running while a call is in flight");
  assert.equal(existsSync(join(d.dir, "daemon.port")), true, "endpoint kept during the drain");

  // A bridge starting now still finds a live daemon (subscribe answers)…
  const old = await fakeBridge(d.endpoint); // pre-v7 style: no protocolVersion
  assert.equal(old.sub.ok, true);
  // …but a new request is refused before it runs, with the plain message.
  const refused = await old.call({ type: "list_tabs" });
  assert.equal(refused.ok, false);
  assert.equal(refused.kind, "daemon_draining");
  assert.equal(refused.error, DAEMON_DRAINING_MESSAGE);
  assert.equal(kinds(chrome, "tabs_query"), 0, "never reached the extension");
  assert.equal((await newer.call({ type: "shutdown", takeoverNonce: nonce })).kind, "shutdown_in_progress");

  const done = await inFlight;
  assert.equal(done.ok, true);
  assert.deepEqual(done.result, { tabSeen: 11 }, "the real result, not outcome_unknown");
  assert.equal(await d.exited, 0);
  const exitedAt = Date.now();
  assert.ok(answeredAt > 0 && answeredAt <= exitedAt, "exited only after answering");
  await a.closed;
  assert.deepEqual(a.pushes, [{ type: "daemon_closing" }], "the last line on every socket");
  assert.equal(existsSync(join(d.dir, "daemon.port")), false, "endpoint files removed on exit");
  // Leases handed on, tagged with this takeover's nonce.
  const handoff = JSON.parse(readFileSync(join(d.dir, DAEMON_HANDOFF_FILE), "utf8"));
  assert.equal(handoff.nonce, nonce);
  assert.deepEqual(
    handoff.leases.map((l) => [l.tabId, l.sessionId, l.agentLabel, l.browser, l.localTabId]),
    [[11, "s-a", "A", "chrome", 11]],
  );
  for (const b of [a, newer, old]) b.close();
});

test("live daemon: a v7 bridge refused daemon_draining waits for the close and sends it once to the new daemon", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  const d1 = await startDaemon();
  const d2 = await startDaemon();
  t.after(() => Promise.all([d1.stop(), d2.stop()]));
  const ext1 = fakeExtension(d1.relay, "", [tab(11)], { delayMs: { evaluate: 1500 } });
  const ext2 = fakeExtension(d2.relay, "", [tab(21)]);
  await Promise.all([ext1.opened, ext2.opened]);
  const holder = await fakeBridge(d1.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION });
  assert.equal((await holder.call({ type: "switch_tab", tabId: 11 })).ok, true);
  const held = holder.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } });
  await waitFor(() => kinds(ext1, "evaluate") === 1, 5000, "exec in flight");

  // Recovery finds the replacing daemon once the old one has gone.
  let recoveries = 0;
  const c = new DaemonClient(d1.endpoint, "agent", async () => {
    recoveries++;
    await d1.exited;
    return d2.endpoint;
  });
  t.after(() => c.close());
  await c.connect();
  const newer = await fakeBridge(d1.endpoint, { protocolVersion: NEWER });
  assert.equal((await newer.call({ type: "shutdown", takeoverNonce: "x".repeat(32) })).ok, true);

  const listed = await c.send({ type: "list_tabs" });
  assert.deepEqual(listed.map((x) => x.id), [21]);
  assert.equal(kinds(ext1, "tabs_query"), 0, "never ran on the draining daemon");
  assert.equal(kinds(ext2, "tabs_query"), 1, "ran exactly once on the new daemon");
  assert.equal(recoveries, 1);
  assert.equal((await held).ok, true);
  holder.close();
  newer.close();
});

test("bridge: requests the draining daemon never answered (daemon_closing) are sent again after the close, even open_tab, once", async (t) => {
  const { DaemonClient } = await import("../../dist/test-exports.mjs");
  const stub = await stubDaemon((req, conn) => {
    if (req.type === "subscribe") return { ok: true, protocolVersion: DAEMON_PROTOCOL_VERSION, pid: 1 };
    if (req.type === "open_tab") return conn === 1 ? "bye" : tab(5);
    return { ok: true };
  });
  const c = new DaemonClient(stub.endpoint, "agent", async () => stub.endpoint);
  t.after(() => (c.close(), stub.close()));
  await c.connect();
  const opened = await c.send({ type: "open_tab", url: "https://a.test/" });
  assert.equal(opened.id, 5, "never outcome_unknown: the daemon said it never ran");
  assert.deepEqual(stub.seen, ["1:subscribe", "1:open_tab", "2:subscribe", "2:open_tab"]);
});

test("live daemon: replaceDaemon goes on when the old daemon is killed mid-drain; nothing is handed on", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const { replaceDaemon } = await import("../../dist/test-exports.mjs");
  const chrome = fakeExtension(d.relay, "", [tab(11)], { delayMs: { evaluate: 25_000 } });
  await chrome.opened;
  const a = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-killed" });
  assert.equal((await a.call({ type: "switch_tab", tabId: 11 })).ok, true);
  void a.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } });
  await waitFor(() => kinds(chrome, "evaluate") === 1, 5000, "exec in flight");
  await withRelayEnv(d, async () => {
    const newer = await fakeBridge(d.endpoint, { protocolVersion: NEWER });
    const fresh = await replaceDaemon(d.dir, ENTRY, d.endpoint, async (takeoverNonce) => {
      const r = await newer.call({ type: "shutdown", takeoverNonce });
      if (!r.ok) throw new Error(r.error);
      setTimeout(() => d.child.kill(), 300);
      return { closed: newer.closed };
    });
    await d.exited;
    assert.notEqual(d.child.exitCode, 0, "the old daemon was killed, not drained");
    assert.notEqual(fresh.port, d.endpoint.port);
    assert.equal(existsSync(join(d.dir, DAEMON_HANDOFF_FILE)), false);
    const back = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-killed" });
    const ex = await back.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } });
    assert.equal(ex.error, "lease_required", "no lease survives a daemon that died");
    back.close();
    newer.close();
    a.close();
    await stopSpawned(d.dir);
  });
});

test("live daemon: leases carried to the nonce-matched new daemon hold again once their session resubscribes", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const { replaceDaemon } = await import("../../dist/test-exports.mjs");
  const chrome = fakeExtension(d.relay, "", [tab(11), tab(12), tab(13)]);
  await chrome.opened;
  const holders = {};
  for (const [sid, tabId] of [["s-a", 11], ["s-c", 12], ["s-d", 13]]) {
    holders[sid] = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: sid, agentLabel: sid });
    assert.equal((await holders[sid].call({ type: "switch_tab", tabId })).ok, true);
  }
  await withRelayEnv(d, async () => {
    const newer = await fakeBridge(d.endpoint, { protocolVersion: NEWER });
    const fresh = await replaceDaemon(d.dir, ENTRY, d.endpoint, async (takeoverNonce) => {
      const r = await newer.call({ type: "shutdown", takeoverNonce });
      if (!r.ok) throw new Error(r.error);
      return { closed: newer.closed };
    });
    assert.equal(await d.exited, 0);
    assert.equal(existsSync(join(d.dir, DAEMON_HANDOFF_FILE)), false, "consumed by the new daemon");
    const journal = readFileSync(join(d.dir, "liveness.jsonl"), "utf8");
    assert.match(journal, /"event":"lease_handoff_written","leases":3,"browsers":\["chrome"\]/);
    assert.match(journal, /"event":"lease_handoff_loaded","offered":3,"loaded":3,"browsers":\["chrome"\]/);

    // A call sent before Chrome is back waits for it instead of being refused.
    const early = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-early" });
    const waiting = early.call({ type: "list_tabs", browser: "chrome" });
    // The user's Chrome reconnects to the new daemon; tab 13 has gone meanwhile.
    const chrome2 = fakeExtension(d.relay, "", [tab(11), tab(12)]);
    await chrome2.opened;
    const waited = await waiting;
    assert.equal(waited.ok, true, "the gap call waited for Chrome");
    assert.deepEqual(waited.result.map((x) => x.id), [11, 12]);
    // Two tab queries: the gap call's and the carried-lease check.
    await waitFor(() => kinds(chrome2, "tabs_query") === 2, 5000, "carried tabs checked");
    await sleep(200);

    const other = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-b" });
    // s-c has not come back: its carried lease blocks nobody and is dropped.
    assert.equal((await other.call({ type: "switch_tab", tabId: 12 })).ok, true);
    const c2 = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-c" });
    assert.equal((await c2.call({ type: "exec", tabId: 12, command: { kind: "evaluate", expression: "1" } })).error, "lease_required");
    // s-a resubscribes: it holds tab 11 again, against everyone else.
    const a2 = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-a" });
    const taken = await other.call({ type: "switch_tab", tabId: 11 });
    assert.equal(taken.error, "tab_leased");
    assert.equal(taken.leasedBy, "s-a");
    const ex = await a2.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } });
    assert.deepEqual(ex.result, { tabSeen: 11 });
    assert.ok(
      chrome2.requests.some((r) => r.command.kind === "indicator_state" && r.tabId === 11 && r.command.state.state === "leased"),
      "the lease indicator is sent again",
    );
    // s-d's tab was gone when Chrome reported its tabs: dropped.
    const d2 = await fakeBridge(fresh, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-d" });
    assert.equal((await d2.call({ type: "exec", tabId: 13, command: { kind: "evaluate", expression: "1" } })).error, "lease_required");
    for (const b of [early, other, c2, a2, d2, newer, ...Object.values(holders)]) b.close();
    chrome2.ws.close();
    await stopSpawned(d.dir);
  });
});

const handoffLease = (tabId, sessionId) => ({
  tabId,
  sessionId,
  agentLabel: sessionId,
  claimedAt: 1,
  browser: "chrome",
  browserIndex: 0,
  localTabId: tabId,
});

test("live daemon: a handoff is loaded only with its nonce; a cold start deletes it unread", async (t) => {
  const nonce = "k".repeat(32);
  const withHandoff = (content) => {
    const dir = mkdtempSync(join(tmpdir(), "bamcp-handoff-"));
    writeFileSync(join(dir, DAEMON_HANDOFF_FILE), content);
    return dir;
  };
  const full = JSON.stringify({ nonce, leases: [handoffLease(11, "s-x")] });
  const leaseOf11 = async (d) => {
    const ext = fakeExtension(d.relay, "", [tab(11)]);
    await ext.opened;
    const x = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-x" });
    const r = await x.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } });
    x.close();
    ext.ws.close();
    return r.ok ? "held" : r.error;
  };
  // Started with the takeover's nonce: the lease is back.
  const matched = await startDaemon({ dir: withHandoff(full), env: { [TAKEOVER_NONCE_ENV]: nonce } });
  t.after(() => matched.stop());
  assert.equal(existsSync(join(matched.dir, DAEMON_HANDOFF_FILE)), false);
  assert.equal(await leaseOf11(matched), "held");
  // Cold start (no nonce): deleted, not loaded.
  const cold = await startDaemon({ dir: withHandoff(full) });
  t.after(() => cold.stop());
  assert.equal(existsSync(join(cold.dir, DAEMON_HANDOFF_FILE)), false);
  assert.equal(await leaseOf11(cold), "lease_required");
  // A partial file with the right nonce: no leases, no error.
  const partial = await startDaemon({ dir: withHandoff(full.slice(0, 60)), env: { [TAKEOVER_NONCE_ENV]: nonce } });
  t.after(() => partial.stop());
  assert.equal(existsSync(join(partial.dir, DAEMON_HANDOFF_FILE)), false);
  assert.equal(await leaseOf11(partial), "lease_required");
});

test("takeover handoff file: atomic write; read once; wrong nonce, missing, partial or malformed means no leases and no browsers", async () => {
  const { takeTakeoverHandoff, writeTakeoverHandoff } = await import("../../dist/test-exports.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bamcp-handoff-unit-"));
  const none = { leases: [], browsers: [] };
  const write = (browsers = ["chrome", "engine:titan"]) =>
    writeTakeoverHandoff(dir, nonce, { leases: [handoffLease(11, "s-1")], browsers });
  const nonce = "a".repeat(32);
  try {
    const path = join(dir, DAEMON_HANDOFF_FILE);
    assert.deepEqual(takeTakeoverHandoff(dir, nonce), none, "missing file");
    write();
    assert.deepEqual(readdirSync(dir), [DAEMON_HANDOFF_FILE], "no temp file left behind");
    const got = takeTakeoverHandoff(dir, nonce);
    assert.deepEqual(got.leases.map((l) => l.tabId), [11]);
    assert.deepEqual(got.browsers, ["chrome", "engine:titan"]);
    assert.equal(existsSync(path), false, "deleted once read");
    write();
    assert.deepEqual(takeTakeoverHandoff(dir, "b".repeat(32)), none, "another takeover's nonce");
    assert.equal(existsSync(path), false);
    write();
    assert.deepEqual(takeTakeoverHandoff(dir, undefined), none, "cold start");
    assert.equal(existsSync(path), false);
    for (const bad of ["", "{", "null", "[]", JSON.stringify({ nonce, leases: "x" })]) {
      writeFileSync(path, bad);
      assert.deepEqual(takeTakeoverHandoff(dir, nonce), none, `malformed: ${bad}`);
    }
    writeFileSync(path, JSON.stringify({ nonce, leases: [handoffLease(11, "s-1"), { tabId: "x" }, null] }));
    assert.deepEqual(takeTakeoverHandoff(dir, nonce).leases.map((l) => l.tabId), [11], "bad entries skipped");
    // A v7 daemon's handoff names no browsers; a bad browser list expects none.
    for (const browsers of [undefined, "chrome", ["chrome", "engine:"], ["chrome", 3], ["firefox"]]) {
      writeFileSync(path, JSON.stringify({ nonce, leases: [], browsers }));
      assert.deepEqual(takeTakeoverHandoff(dir, nonce).browsers, [], `browsers: ${JSON.stringify(browsers)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live daemon: after a takeover, a call for a browser the handoff lists waits for it to reconnect; cold, unlisted or bad handoffs refuse at once", async (t) => {
  const nonce = "w".repeat(32);
  const handoff = (browsers) => {
    const dir = mkdtempSync(join(tmpdir(), "bamcp-expect-"));
    writeFileSync(join(dir, DAEMON_HANDOFF_FILE), JSON.stringify({ nonce, leases: [], browsers }));
    return dir;
  };
  const bridgeOn = async (d) => {
    const b = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION });
    t.after(() => b.close());
    return b;
  };
  // Listed and started with the takeover's nonce: the call waits (no sleep, no
  // resend) and goes on the browser's connection.
  const listed = await startDaemon({ dir: handoff(["chrome"]), env: { [TAKEOVER_NONCE_ENV]: nonce } });
  t.after(() => listed.stop());
  const b = await bridgeOn(listed);
  const pending = b.call({ type: "list_tabs", browser: "chrome" });
  await sleep(300);
  const ext = fakeExtension(listed.relay, "", [tab(21)]);
  await ext.opened;
  const r = await pending;
  assert.equal(r.ok, true);
  assert.deepEqual(r.result.map((x) => x.id), [21]);
  assert.match(readFileSync(join(listed.dir, "liveness.jsonl"), "utf8"), /"event":"lease_handoff_loaded","offered":0,"loaded":0,"browsers":\["chrome"\]/);
  ext.ws.close();

  // Listed but it never comes back: the call ends at its own deadline with the
  // honest not-connected error naming the takeover, never a hang.
  const gone = await startDaemon({ dir: handoff(["chrome"]), env: { [TAKEOVER_NONCE_ENV]: nonce } });
  t.after(() => gone.stop());
  const g = await bridgeOn(gone);
  const started = Date.now();
  const late = await g.call({ type: "fetch", browser: "chrome", req: { url: "https://site21.test/", method: "GET", timeoutMs: 200 } });
  assert.equal(late.ok, false);
  assert.equal(late.kind, "extension_disconnected");
  assert.match(late.error, /extension not connected \(last disconnect: daemon takeover, \d+s ago\)/);
  assert.ok(Date.now() - started >= 5000, "waited out the call's own deadline");

  // Refused at once, as before this protocol: a cold start (no nonce), a
  // browser the handoff does not list, a v7 handoff naming none, a bad list.
  for (const [label, dir, env] of [
    ["cold start", handoff(["chrome"]), {}],
    ["not listed", handoff(["engine:titan"]), { [TAKEOVER_NONCE_ENV]: nonce }],
    ["v7 handoff", handoff(undefined), { [TAKEOVER_NONCE_ENV]: nonce }],
    ["bad list", handoff(["chrome", "engine:"]), { [TAKEOVER_NONCE_ENV]: nonce }],
  ]) {
    const d = await startDaemon({ dir, env });
    t.after(() => d.stop());
    const x = await bridgeOn(d);
    const t0 = Date.now();
    const res = await x.call({ type: "list_tabs", browser: "chrome" });
    assert.equal(res.kind, "extension_disconnected", label);
    assert.ok(Date.now() - t0 < 2000, `${label}: refused at once`);
  }
});

test("daemon.lock: held while its holder process lives (pid + OS start time), not by age; old timestamp locks keep the age rule", async (t) => {
  const { daemonLockHeld, processStartTime, refreshDaemonLockTimestamp } = await import("../../dist/test-exports.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bamcp-lock-"));
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  const holderExited = new Promise((r) => holder.once("exit", r));
  t.after(() => {
    if (holder.exitCode === null) holder.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const lock = (text) => writeFileSync(join(dir, "daemon.lock"), text);
  const start = await processStartTime(holder.pid);
  assert.ok(start && !/\s/.test(start), `OS start time token for ${holder.pid}: ${start}`);
  const longAgo = Date.now() - 10 * 60_000;

  lock(`${longAgo} ${holder.pid} ${start}`);
  assert.equal(await daemonLockHeld(dir), true, "held while the holder lives, however old");
  assert.equal(Date.now() - parseInt(`${Date.now()} ${holder.pid} ${start}`, 10) < 30_000, true, "older bridges still parse a timestamp");
  lock(`${Date.now()} ${holder.pid} 12345`);
  assert.equal(await daemonLockHeld(dir), false, "same pid, other start time: a reused pid is not the holder");
  // The OS cannot tell: fall back to the age rule.
  const blind = { pidAlive: () => true, processStartTime: async () => null };
  lock(`${Date.now()} ${holder.pid} ${start}`);
  assert.equal(await daemonLockHeld(dir, blind), true);
  lock(`${longAgo} ${holder.pid} ${start}`);
  assert.equal(await daemonLockHeld(dir, blind), false);
  // A draining daemon's exit refreshes the age and keeps the holder.
  refreshDaemonLockTimestamp(dir);
  const refreshed = readFileSync(join(dir, "daemon.lock"), "utf8").split(" ");
  assert.ok(Date.now() - Number(refreshed[0]) < 5000);
  assert.deepEqual(refreshed.slice(1), [String(holder.pid), start]);

  holder.kill();
  await holderExited;
  lock(`${Date.now()} ${holder.pid} ${start}`);
  assert.equal(await daemonLockHeld(dir), false, "holder dead: not held, however young");

  // Old-format lock (timestamp only), as an older bridge writes it.
  lock(String(Date.now()));
  assert.equal(await daemonLockHeld(dir), true);
  lock(String(longAgo));
  assert.equal(await daemonLockHeld(dir), false);
  // Holder known but its start time not: alive and young.
  lock(`${Date.now()} ${process.pid} -`);
  assert.equal(await daemonLockHeld(dir), true);
  lock(`${longAgo} ${process.pid} -`);
  assert.equal(await daemonLockHeld(dir), false);
});

// ─── daemon lifetime ─────────────────────────────────────────────────

const journalEvents = (dir) =>
  readFileSync(join(dir, "liveness.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** A bare TCP connection to the daemon that never subscribes (an endpoint probe). */
async function rawConnection(endpoint) {
  const sock = createConnection({ host: "127.0.0.1", port: endpoint.port });
  await new Promise((r, j) => (sock.once("connect", r), sock.once("error", j)));
  sock.on("error", () => {});
  const closed = new Promise((r) => sock.once("close", r));
  return { sock, closed };
}

test("live daemon: probes and unsubscribed connections neither keep the daemon alive nor end it; the last subscribed bridge leaving does", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const chrome = fakeExtension(d.relay, "", [tab(11)]);
  await chrome.opened;
  // A fresh daemon nobody has subscribed to yet survives probes and a bad subscribe.
  for (let i = 0; i < 3; i++) {
    const p = await rawConnection(d.endpoint);
    p.sock.destroy();
    await p.closed;
  }
  const bad = await fakeBridge({ ...d.endpoint, token: "wrong" });
  assert.equal(bad.sub.ok, false);
  bad.close();
  await bad.closed;
  const a = await fakeBridge(d.endpoint, { sessionId: "s-a" });
  assert.equal(a.sub.ok, true, "still serving after probes and an unsubscribed close");
  const b = await fakeBridge(d.endpoint, { sessionId: "s-b" });
  // An unsubscribed connection left open does not keep it alive.
  const idle = await rawConnection(d.endpoint);
  a.close();
  await waitFor(() => journalEvents(d.dir).some((e) => e.event === "bridge_close" && e.sessionId === "s-a"), 5000, "a's close");
  assert.equal((await b.call({ type: "list_tabs", browser: "chrome" })).ok, true, "one bridge left: still serving");
  assert.equal(d.child.exitCode, null);
  b.close();
  assert.equal(await d.exited, 0, "the last bridge leaving ends it cleanly");
  await idle.closed;
  assert.equal(existsSync(join(d.dir, "daemon.port")), false, "endpoint files removed");
  assert.equal(existsSync(join(d.dir, "subscribe.token")), false);
  const events = journalEvents(d.dir);
  assert.deepEqual(events.at(-1), { ...events.at(-1), event: "daemon_exit", reason: "no bridges" });
  assert.equal(events.filter((e) => e.event === "daemon_exit").length, 1);
});

test("live daemon: a draining daemon is not ended by the last bridge leaving; the drain still ends it", async (t) => {
  const d = await startDaemon();
  t.after(() => d.stop());
  const chrome = fakeExtension(d.relay, "", [tab(11)], { delayMs: { evaluate: 1500 } });
  await chrome.opened;
  const a = await fakeBridge(d.endpoint, { protocolVersion: DAEMON_PROTOCOL_VERSION, sessionId: "s-a" });
  assert.equal((await a.call({ type: "switch_tab", tabId: 11 })).ok, true);
  void a.call({ type: "exec", tabId: 11, command: { kind: "evaluate", expression: "1" } });
  await waitFor(() => kinds(chrome, "evaluate") === 1, 5000, "exec reached the extension");
  const newer = await fakeBridge(d.endpoint, { protocolVersion: NEWER, sessionId: "s-newer" });
  assert.equal((await newer.call({ type: "shutdown", takeoverNonce: "n".repeat(32) })).ok, true);
  // Every subscribed bridge leaves while the call is still in flight.
  a.close();
  newer.close();
  await waitFor(() => journalEvents(d.dir).filter((e) => e.event === "bridge_close").length === 2, 5000, "both closes");
  assert.equal(d.child.exitCode, null, "the drain, not the last-bridge rule, owns the exit");
  assert.equal(existsSync(join(d.dir, "daemon.port")), true, "endpoint kept during the drain");
  assert.equal(await d.exited, 0, "the drain ends it once nothing is in flight");
  const events = journalEvents(d.dir).map((e) => e.event);
  assert.ok(events.includes("daemon_drained"));
  assert.equal(events.includes("daemon_exit"), false);
});

test("daemon command: the launcher and the daemon share the entry or dispatcher shape", async () => {
  const { daemonCommand, DAEMON_LAUNCH_FLAG } = await import("../../dist/test-exports.mjs");
  assert.equal(DAEMON_LAUNCH_FLAG, "--daemon-launch");
  assert.deepEqual(daemonCommand(ENTRY, DAEMON_LAUNCH_FLAG), { cmd: process.execPath, args: [ENTRY, DAEMON_LAUNCH_FLAG] });
  assert.deepEqual(daemonCommand(ENTRY, "--daemon"), { cmd: process.execPath, args: [ENTRY, "--daemon"] });
  const missing = join(tmpdir(), "bamcp-no-such-entry.js");
  assert.deepEqual(daemonCommand(missing, "--daemon", { MCP_HOST_DISPATCHER: "/opt/host/bin/host" }), {
    cmd: "/opt/host/bin/host",
    args: ["run-mcp", "browser-automation-mcp", "--daemon"],
  });
  assert.deepEqual(daemonCommand(missing, DAEMON_LAUNCH_FLAG, { MCP_HOST_DISPATCHER: '["python", "-m", "host"]' }), {
    cmd: "python",
    args: ["-m", "host", "run-mcp", "browser-automation-mcp", DAEMON_LAUNCH_FLAG],
  });
  assert.throws(() => daemonCommand(missing, "--daemon", {}), /MCP_HOST_DISPATCHER unset/);
  // The launcher is never mistaken for a daemon by the pre-version takeover's check.
  assert.equal(looksLikeDaemonCommandLine(`node index.js ${DAEMON_LAUNCH_FLAG}`), false);
});

/**
 * A stand-in entry: as the launcher it runs the real launchDaemon; as the
 * "daemon" it records who it is, writes an endpoint and exits at once.
 */
function fakeEntry(dir) {
  const exportsUrl = new URL("../../dist/test-exports.mjs", import.meta.url).href;
  const path = join(dir, "fake-entry.mjs");
  writeFileSync(
    path,
    `import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.BROWSER_AUTOMATION_MCP_RUNTIME_DIR;
if (process.argv.includes("--daemon-launch")) {
  writeFileSync(join(dir, "launcher.pid"), String(process.pid));
  const { launchDaemon } = await import(${JSON.stringify(exportsUrl)});
  launchDaemon(process.argv[1]);
} else if (process.argv.includes("--daemon")) {
  console.log("fake daemon stdout");
  writeFileSync(join(dir, "fake-daemon.json"), JSON.stringify({
    pid: process.pid,
    ppid: process.ppid,
    nonce: process.env[${JSON.stringify(TAKEOVER_NONCE_ENV)}] ?? null,
  }));
  writeFileSync(join(dir, "subscribe.token"), "tok");
  writeFileSync(join(dir, "daemon.port"), "1");
}
`,
  );
  return path;
}

const pidGone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
};

test("spawn: the daemon is started through a launcher that exits, so it is no descendant of the bridge; env and log reach it", async (t) => {
  const { ensureDaemon, replaceDaemon } = await import("../../dist/test-exports.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bamcp-launch-"));
  const saved = process.env[TAKEOVER_NONCE_ENV];
  t.after(() => {
    if (saved === undefined) delete process.env[TAKEOVER_NONCE_ENV];
    else process.env[TAKEOVER_NONCE_ENV] = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  const entry = fakeEntry(dir);
  // Cold start: a nonce in the bridge's own env is never inherited.
  process.env[TAKEOVER_NONCE_ENV] = "x".repeat(32);
  assert.deepEqual(await ensureDaemon(dir, entry), { port: 1, token: "tok" });
  const info = await waitFor(
    () => existsSync(join(dir, "fake-daemon.json")) && JSON.parse(readFileSync(join(dir, "fake-daemon.json"), "utf8")),
    10_000,
    "fake daemon record",
  );
  const launcherPid = Number(readFileSync(join(dir, "launcher.pid"), "utf8"));
  assert.notEqual(info.ppid, process.pid, "the daemon's parent is not the bridge");
  if (process.platform === "win32") assert.equal(info.ppid, launcherPid, "its recorded parent is the launcher");
  await waitFor(() => pidGone(launcherPid), 10_000, "launcher exit");
  assert.equal(info.nonce, null, "a cold start never inherits a nonce");
  await waitFor(() => readFileSync(join(dir, "daemon.log"), "utf8").includes("fake daemon stdout"), 5000, "daemon output in daemon.log");
  assert.equal(existsSync(join(dir, "daemon.lock")), false, "lock released");

  // A takeover's daemon gets exactly the replacer's nonce through the launcher.
  for (const f of ["fake-daemon.json", "daemon.port", "subscribe.token"]) rmSync(join(dir, f));
  let sent;
  const gone = { port: await freePort(), token: "old" };
  await replaceDaemon(dir, entry, gone, async (nonce) => ((sent = nonce), { closed: Promise.resolve() }));
  const taken = await waitFor(
    () => existsSync(join(dir, "fake-daemon.json")) && JSON.parse(readFileSync(join(dir, "fake-daemon.json"), "utf8")),
    10_000,
    "takeover daemon record",
  );
  assert.match(sent, /^[0-9a-f]{32}$/);
  assert.equal(taken.nonce, sent);
});

test("spawn: a launcher that cannot start the daemon exits nonzero with the reason", async () => {
  const exportsUrl = new URL("../../dist/test-exports.mjs", import.meta.url).href;
  const env = { ...process.env };
  delete env.MCP_HOST_DISPATCHER;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", `const m = await import(${JSON.stringify(exportsUrl)}); m.launchDaemon(${JSON.stringify(join(tmpdir(), "bamcp-no-such-entry.js"))});`],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  const code = await new Promise((r) => child.once("exit", r));
  assert.equal(code, 1);
  assert.match(stderr, /could not start the daemon: daemon entry not on disk and MCP_HOST_DISPATCHER unset/);
});
