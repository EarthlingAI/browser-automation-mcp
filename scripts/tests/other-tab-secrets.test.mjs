// No tool result carries another tab's sign-in codes, tokens or credentials.
//
// End to end over real MCP: a real bridge (stdio) and a real daemon in a temp
// runtime dir on free relay ports (never 9223/9224), driven by a fake
// extension whose tabs hold invented secrets. Every tool result's full text is
// searched for every secret, so a new field that leaks one fails here too.
//
// OTHER_TAB_DAEMON_ENTRY / OTHER_TAB_BRIDGE_ENTRY point either side at another
// build's dist/index.js, to prove a new bridge against an older daemon.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BROWSER_EXTENSION_ORIGIN } from "../../dist/test-exports.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY = join(here, "../../dist/index.js");
const DAEMON_ENTRY = process.env.OTHER_TAB_DAEMON_ENTRY ?? DIST_ENTRY;
const BRIDGE_ENTRY = process.env.OTHER_TAB_BRIDGE_ENTRY ?? DIST_ENTRY;

// ─── the user's tabs (every secret is invented) ──────────────────────

const WORK = 1; // the agent's own page
const MAIL = 2; // the user's focused tab: a one-time code in its title
const OAUTH = 3; // a finished sign-in: code, state and token in its address
const RESET = 4; // untitled page: Chrome shows the address as the title
const DEVICE = 5; // device sign-in: a letters-only code
const HELD = 6; // a sign-in page this agent also holds
const POPUP = 7; // sign-in window opened by WORK
const CREATED = 8;
const WORDS = 9; // recovery words in the title, a capability in the subdomain
const CUSTOM = 10; // an app-specific scheme
const INTRANET = 11; // a one-word host
const DOMAIN = 12; // a code as the registered domain itself
const OFFICE = 13; // the same under another public ending
const PORT = 14; // a code as a loopback port

const SECRETS = [
  "482913",
  "739 204",
  "oauth-code-Zq81",
  "state-Vb77",
  "access-Tk55",
  "resetpathtoken",
  "basicpass",
  "WDJB-MJHT",
  "popup-Rq19",
  "popupfragment",
  "605172",
  "held-page-secret",
  "maple river lantern",
  "k7q",
  "quietharbour",
  "customschemetoken",
  "onewordhost",
  "focuslookuptext",
  "plantedcode",
  "48291",
];

const tab = (id, url, title, extra = {}) => ({ id, url, title, windowId: 1, active: false, incognito: false, ...extra });
const initialTabs = () => [
  tab(WORK, "https://work.test/board", "Work board"),
  tab(MAIL, "https://mail.test/inbox/482913", "482913 is your Acme code - Mail", { active: true }),
  tab(OAUTH, "https://app.test/cb?code=oauth-code-Zq81&state=state-Vb77#access_token=access-Tk55", "Signing you in, use 739 204"),
  tab(RESET, "https://user:basicpass@accounts.test/reset/resetpathtoken", "accounts.test/reset/resetpathtoken"),
  tab(DEVICE, "https://device.test/activate/WDJB-MJHT", "Enter WDJB-MJHT to continue"),
  tab(HELD, "https://login.test/step?otp=605172", "Your code is G-605172"),
  tab(WORDS, "https://quietharbour.preview.test/", "Recovery words: maple river lantern, pin k7q"),
  tab(CUSTOM, "web+auth:customschemetoken", "about:customschemetoken"),
  tab(INTRANET, "http://onewordhost/", ""),
  tab(DOMAIN, "https://plantedcode.example/", ""),
  tab(OFFICE, "https://plantedcode.office/", ""),
  tab(PORT, "http://localhost:48291/", ""),
];
const popupTab = () => tab(POPUP, "https://idp.test/authorize?request=popup-Rq19#popupfragment", "", { active: true });

const page = (name) => ({
  role: "WebArea",
  name,
  depth: 0,
  children: [
    { nodeId: "1", role: "button", name: `${name} button`, depth: 1, rect: { x: 1, y: 1, w: 9, h: 9 }, inViewport: true, children: [] },
  ],
});

/** Answers like the real extension; `popupOnClick` opens a sign-in window from the clicked tab. */
function fakeExtension(port) {
  const tabs = initialTabs();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: BROWSER_EXTENSION_ORIGIN });
  const state = { ws, tabs, requests: [], popupOnClick: false, focusedLookupFails: false, delayMs: {} };
  const focused = () => {
    const t = tabs.find((x) => x.active);
    return t ? { id: t.id, title: t.title, url: t.url } : null;
  };
  const activate = (id) => tabs.forEach((t) => (t.active = t.id === id));
  const answer = (req) => {
    const c = req.command;
    switch (c.kind) {
      case "tabs_query": {
        const q = (c.query ?? "").toLowerCase();
        return tabs.filter((t) => t.title.toLowerCase().includes(q) || t.url.toLowerCase().includes(q));
      }
      case "get_focused_tab":
        if (state.focusedLookupFails) throw new Error("cannot read focuslookuptext");
        return focused();
      case "tabs_create": {
        const previousActiveTab = focused();
        const t = tab(CREATED, c.url, "Docs");
        tabs.push(t);
        return { ...t, navigated: true, settledAt: 1, previousActiveTab };
      }
      case "bring_to_front": {
        const previousActiveTab = focused();
        activate(req.tabId);
        return { broughtToFront: true, windowId: 1, previousActiveTab };
      }
      case "snapshot_capture":
        return { tree: page(req.tabId === HELD ? "held-page-secret" : `page ${req.tabId}`), cssViewport: { w: 100, h: 100 } };
      default:
        return { ok: true };
    }
  };
  ws.on("message", (raw) => {
    const req = JSON.parse(String(raw));
    state.requests.push(req);
    let env;
    if (req.command.kind === "click_xy" && state.popupOnClick) {
      state.popupOnClick = false;
      const p = popupTab();
      tabs.push(p);
      env = { events: [{ kind: "popup", tabId: p.id, url: p.url, restoredFocus: true, leased: true }] };
      ws.send(JSON.stringify({ type: "tab_created", tab: p }));
      ws.send(JSON.stringify({ type: "popup_opened", openerTabId: req.tabId, tab: p }));
    }
    let reply;
    try {
      reply = { id: req.id, ok: true, result: answer(req), ...(env ? { env } : {}) };
    } catch (e) {
      reply = { id: req.id, ok: false, error: e.message };
    }
    const deliver = () => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(reply));
    if (state.delayMs[req.command.kind]) setTimeout(deliver, state.delayMs[req.command.kind]);
    else deliver();
  });
  state.opened = new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      for (const t of tabs) ws.send(JSON.stringify({ type: "tab_updated", tab: t }));
      resolve();
    });
  });
  return state;
}

// ─── harness ─────────────────────────────────────────────────────────

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function waitFor(pred, what) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), "bamcp-othertab-"));
  const relay = await freePort();
  const engineRelay = await freePort();
  for (const p of [relay, engineRelay]) assert.ok(p !== 9223 && p !== 9224);
  const env = {
    ...process.env,
    BROWSER_AUTOMATION_MCP_RUNTIME_DIR: dir,
    BROWSER_AUTOMATION_MCP_RELAY_PORT: String(relay),
    BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT: String(engineRelay),
  };
  // Whatever the host exported for its own bridge must not reach this one.
  for (const k of ["MCP_TRANSPORT", "MCP_HTTP_PORT", "BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID", "BROWSER_AUTOMATION_MCP_HOST_WAKE_URL", "BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER"])
    delete env[k];

  const daemon = spawn(process.execPath, [DAEMON_ENTRY, "--daemon"], { env, stdio: "ignore" });
  const exited = new Promise((r) => daemon.once("exit", r));
  const client = new Client({ name: "other-tab-test", version: "0" });
  let ext;
  t.after(async () => {
    await client.close().catch(() => {});
    ext?.ws.terminate();
    if (daemon.exitCode === null) daemon.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  await waitFor(
    () => ["daemon.port", "subscribe.token"].every((f) => existsSync(join(dir, f)) && readFileSync(join(dir, f), "utf8").trim()),
    "daemon endpoint",
  );
  ext = await waitFor(async () => {
    const e = fakeExtension(relay);
    return e.opened.then(() => e, () => null);
  }, "extension relay");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE_ENTRY], env, stderr: "ignore" }));

  /** Call a tool; fail if its result shows any secret not listed in `own`. */
  const call = async (name, args = {}, own = []) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content.map((c) => c.text ?? "").join("\n");
    const leaked = SECRETS.filter((s) => text.includes(s) && !own.includes(s));
    assert.deepEqual(leaked, [], `${name} showed another tab's secrets in: ${text}`);
    return { ...JSON.parse(text), isError: !!r.isError };
  };
  return { ext, call };
}

/** Leave previousActiveTab null, so a test exercises only its own path. */
const focusNothing = (ext) => ext.tabs.forEach((x) => (x.active = false));

// ─── the reproduction ────────────────────────────────────────────────

test("listing tabs shows no secret from any tab, and tabs stay findable", async (t) => {
  const { call } = await start(t);
  const all = await call("browser_list_tabs");
  assert.equal(all.count, 12);
  const by = (id) => all.items.find((x) => x.id === id);
  assert.deepEqual(by(MAIL), { id: MAIL, page: "web", windowId: 1, active: true, incognito: false, browser: "user" });
  assert.equal(by(CUSTOM).page, "other");
  for (const id of [OAUTH, WORDS, INTRANET, DOMAIN, OFFICE, PORT]) assert.equal(by(id).page, "web");
  // The filter still matches the whole address and title.
  assert.deepEqual((await call("browser_list_tabs", { query: "/activate/" })).items.map((x) => x.id), [DEVICE]);
  assert.deepEqual((await call("browser_list_tabs", { query: "/cb?" })).items.map((x) => x.id), [OAUTH]);
  assert.deepEqual((await call("browser_list_tabs", { query: "recovery words" })).items.map((x) => x.id), [WORDS]);
  assert.deepEqual((await call("browser_list_tabs", { query: "plantedcode.office" })).items.map((x) => x.id), [OFFICE]);
});

test("a listing leaves out a held sign-in tab's secrets too", async (t) => {
  const { call, ext } = await start(t);
  focusNothing(ext);
  await call("browser_switch_tab", { tabId: HELD });
  const held = (await call("browser_list_tabs")).items.find((x) => x.id === HELD);
  assert.equal(held.leasedBy.byCurrentSession, true);
  assert.equal(held.page, "web");
});

test("open, switch and foreground name the user's previous tab by id only", async (t) => {
  const { call, ext } = await start(t);
  const opened = await call("browser_open_tab", { url: "https://docs.test/guide/intro?v=a" });
  assert.deepEqual(opened.previousActiveTab, { id: MAIL });
  // The page the agent asked for is its own: reported in full.
  assert.equal(opened.url, "https://docs.test/guide/intro?v=a");

  const switched = await call("browser_switch_tab", { tabId: WORK });
  assert.equal(switched.claimed, WORK);
  assert.deepEqual(switched.previousActiveTab, { id: MAIL });

  const fronted = await call("browser_activate_tab", { tabId: WORK, level: "foreground" });
  assert.deepEqual(fronted.previousActiveTab, { id: MAIL });
  // Enough to put the user's tab back, whatever its address holds.
  await call("browser_switch_tab", { tabId: fronted.previousActiveTab.id });
  await call("browser_activate_tab", { tabId: MAIL, level: "foreground" });
  assert.equal(ext.tabs.find((x) => x.active).id, MAIL);
  for (const tabId of [DOMAIN, PORT]) {
    await call("browser_switch_tab", { tabId });
    await call("browser_activate_tab", { tabId, level: "foreground" });
  }

  // Nothing focused, and a failed lookup, stay distinguishable.
  focusNothing(ext);
  assert.equal((await call("browser_switch_tab", { tabId: WORK })).previousActiveTab, null);
  ext.focusedLookupFails = true;
  const failed = await call("browser_switch_tab", { tabId: WORK });
  assert.equal(failed.previousActiveTab, null);
  assert.equal(failed.previousActiveTabError, "the tab in front could not be read");
});

test("a refused action does not describe the tab it was refused on", async (t) => {
  const { call } = await start(t);
  for (const tabId of [MAIL, OAUTH, RESET, DEVICE, HELD, WORDS, CUSTOM, INTRANET, DOMAIN, OFFICE, PORT]) {
    const r = await call("browser_snapshot", { tabId });
    assert.equal(r.isError, true);
    assert.equal(r.error, "lease_required");
    assert.match(r.hint, /browser_switch_tab/);
    assert.deepEqual(r.surface, { kind: "automation", app: "the browser", action: "snapshot" });
  }
});

test("a sign-in pop-up is announced and usable without its address", async (t) => {
  const { call, ext } = await start(t);
  focusNothing(ext);
  await call("browser_switch_tab", { tabId: WORK });
  ext.popupOnClick = true;
  const r = await call("browser_click_xy", { x: 5, y: 5, tabId: WORK, delay: 0 });
  const popup = r.environment.events.find((e) => e.kind === "popup");
  assert.deepEqual(popup, { kind: "popup", tabId: POPUP, restoredFocus: true, leased: true });
  // Auto-leased: it can be read by asking for it.
  const snap = await call("browser_snapshot", { tabId: POPUP });
  assert.equal(snap.isError, false);
  assert.match(snap.tree, /page 7/);
});

test("an action's automatic snapshot is of the tab acted on, not one looked at earlier", async (t) => {
  const { call, ext } = await start(t);
  focusNothing(ext);
  await call("browser_switch_tab", { tabId: HELD });
  await call("browser_switch_tab", { tabId: WORK });
  // Looking at the sign-in tab is this agent's own deliberate read.
  await call("browser_snapshot", { tabId: HELD }, ["held-page-secret", "605172"]);
  const seen = ext.requests.length;
  const r = await call("browser_press_key", { key: "Tab", tabId: WORK, delay: 0 });
  assert.match(r.snapshot.tree, /page 1/);
  const captured = ext.requests.slice(seen).filter((q) => q.command.kind === "snapshot_capture").map((q) => q.tabId);
  assert.deepEqual(captured, [WORK]);
});

test("overlapping calls keep their own tab, environment and snapshot", async (t) => {
  const { call, ext } = await start(t);
  focusNothing(ext);
  const own = ["held-page-secret"];
  await call("browser_switch_tab", { tabId: HELD });
  await call("browser_switch_tab", { tabId: WORK });

  // The WORK action waits for its snapshot while a HELD action, which opens a
  // sign-in window, starts after it and finishes after it.
  const work = call("browser_press_key", { key: "Tab", delay: 0.6 });
  await waitFor(() => ext.requests.some((q) => q.command.kind === "press_key"), "the WORK action");
  ext.popupOnClick = true;
  const held = call("browser_click_xy", { x: 5, y: 5, tabId: HELD, delay: 1.5 }, own);
  await waitFor(() => ext.requests.some((q) => q.command.kind === "click_xy"), "the HELD action");

  const w = await work;
  assert.match(w.snapshot.tree, /page 1/);
  assert.equal(w.environment, undefined);
  const h = await held;
  assert.match(h.snapshot.tree, /held-page-secret/);
  assert.equal(h.environment.tabId, HELD);
  assert.equal(h.environment.events[0].kind, "popup");
});

test("a call with no tabId stays on the tab it started with", async (t) => {
  const { call, ext } = await start(t);
  focusNothing(ext);
  await call("browser_switch_tab", { tabId: WORK });
  await call("browser_snapshot");
  ext.delayMs.type = 300;
  const fill = call("browser_fill_form", { fields: [{ ref: "1", value: "a" }, { ref: "1", value: "b" }], delay: 0.3 });
  await waitFor(() => ext.requests.some((q) => q.command.kind === "type"), "the first field");
  await call("browser_switch_tab", { tabId: HELD });
  const seen = ext.requests.length;
  const r = await fill;
  assert.equal(r.filled, 2);
  assert.deepEqual(ext.requests.slice(seen).filter((q) => q.command.kind === "snapshot_capture").map((q) => q.tabId), [WORK]);
  assert.deepEqual(ext.requests.filter((q) => q.command.kind === "type").map((q) => q.tabId), [WORK, WORK]);
});

test("errors about old refs carry no text from the page they came from", async (t) => {
  const { call, ext } = await start(t);
  focusNothing(ext);
  await call("browser_switch_tab", { tabId: WORK });
  await call("browser_switch_tab", { tabId: HELD });
  await call("browser_snapshot", {}, ["held-page-secret", "605172"]);
  const tools = [
    ["browser_drag", { ref: "1", targetRef: "77" }],
    ["browser_drag", { ref: "77", targetRef: "1" }],
    ["browser_click", { ref: "77" }],
    ["browser_click", { ref: "77", trusted: true }],
    ["browser_type", { ref: "77", text: "x" }],
    ["browser_hover", { ref: "77" }],
    ["browser_select_option", { ref: "77", value: "x" }],
    ["browser_fill_form", { fields: [{ ref: "77", value: "x" }] }],
    ["browser_snapshot", { scope: "77" }],
  ];
  const tryAll = async (extra) => {
    for (const [name, args] of tools) {
      const r = await call(name, { ...args, ...extra, delay: 0 });
      assert.equal(r.isError, true, name);
    }
  };
  // Held but not this call's tab; then released, by default and by id.
  await tryAll({ tabId: WORK });
  await call("browser_release_tab");
  await tryAll({});
  await tryAll({ tabId: HELD });
  assert.match((await call("browser_drag", { ref: "1", targetRef: "77" })).error, /^no leased tab/);
});
