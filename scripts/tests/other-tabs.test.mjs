// The rules for describing a tab a call was not about (src/bridge/other-tabs.ts).
// other-tab-secrets.test.mjs proves them end to end. Every secret is invented.

import test from "node:test";
import assert from "node:assert/strict";
import { pageKind, reduceResult, reduceEnv } from "../../dist/test-exports.mjs";

test("an address is reduced to one of five fixed words", () => {
  for (const [url, expected] of [
    ["https://hunter.example/", "web"],
    ["http://localhost:48291/hunter", "web"],
    ["HTTPS://hunter.office/", "web"],
    ["about:blank", "browser"],
    ["about:hunter", "browser"],
    ["chrome://hunter/", "browser"],
    ["chrome-extension://hunter/page.html?t=x", "extension"],
    ["file:///C:/hunter.txt", "file"],
    ["data:text/html,hunter", "other"],
    ["blob:https://app.test/hunter", "other"],
    ["web+hunter:hunter", "other"],
    ["hunter:", "other"],
    ["constructor:hunter", "other"],
    ["hunter", "other"],
    ["", "other"],
    [undefined, "other"],
    [{ hunter: 1 }, "other"],
  ])
    assert.equal(pageKind(url), expected, String(url));
});

test("results are reduced by what the call was about", () => {
  const previousActiveTab = { id: 4, title: "482913", url: "https://m.test/482913" };
  const own = { id: 9, url: "https://docs.test/a?b=1", title: "Own 2026" };
  assert.deepEqual(reduceResult({ type: "open_tab", url: own.url }, { ...own, previousActiveTab }), { ...own, previousActiveTab: { id: 4 } });
  assert.deepEqual(reduceResult({ type: "switch_tab", tabId: 9 }, { claimed: 9, previousActiveTab: null }), { claimed: 9, previousActiveTab: null });
  assert.deepEqual(reduceResult({ type: "switch_tab", tabId: 9 }, { claimed: 9, previousActiveTab: null, previousActiveTabError: "cannot read hunter" }), {
    claimed: 9,
    previousActiveTab: null,
    previousActiveTabError: "the tab in front could not be read",
  });
  assert.deepEqual(
    reduceResult({ type: "exec", tabId: 9, command: { kind: "bring_to_front" } }, { broughtToFront: true, previousActiveTab }),
    { broughtToFront: true, previousActiveTab: { id: 4 } },
  );
  // Listed from known fields: one a browser adds later is not passed on.
  const leasedBy = { sessionId: "s", since: 1 };
  assert.deepEqual(
    reduceResult({ type: "list_tabs" }, [{ ...own, windowId: 1, active: true, browser: "chrome", leasedBy, pendingUrl: "https://x.test/hunter" }]),
    [{ id: 9, page: "web", windowId: 1, active: true, incognito: false, browser: "user", leasedBy }],
  );
  // The daemon's key for the user's browser never reaches an agent, whichever request returned it.
  assert.deepEqual(reduceResult({ type: "switch_tab", tabId: 9 }, { id: 9, browser: "chrome" }), { id: 9, browser: "user" });
  assert.deepEqual(reduceResult({ type: "switch_tab", tabId: 9 }, { id: 9, browser: "engine" }), { id: 9, browser: "engine" });
  // A page's own data is never rewritten, whatever it is shaped like.
  const evaluated = { previousActiveTab, url: own.url };
  assert.equal(reduceResult({ type: "exec", tabId: 9, command: { kind: "evaluate", expression: "x" } }, evaluated), evaluated);
  assert.equal(reduceResult({ type: "exec", tabId: 9, command: { kind: "bring_to_front" } }, null), null);
});

test("pop-ups are reduced; other events pass through", () => {
  const dialog = { kind: "dialog", type: "alert", message: "Saved 2026", disposition: "accept", wasArmed: false };
  const popup = { kind: "popup", tabId: 7, url: "https://idp.test/a?r=x", restoredFocus: true, leased: true };
  assert.deepEqual(reduceEnv({ userActed: true, events: [dialog, { ...popup, title: "hunter" }] }), {
    userActed: true,
    events: [dialog, { kind: "popup", tabId: 7, restoredFocus: true, leased: true }],
  });
  assert.equal(reduceEnv(undefined), undefined);
});
