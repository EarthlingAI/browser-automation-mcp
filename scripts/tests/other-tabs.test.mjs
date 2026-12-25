// The rules for describing a tab a call was not about (src/bridge/other-tabs.ts).
// other-tab-secrets.test.mjs proves them end to end. Every secret is invented.

import test from "node:test";
import assert from "node:assert/strict";
import { siteOnly, reduceResult, reduceEnv, reduceTabMeta } from "../../dist/test-exports.mjs";

test("an address is reduced to its public site, and a cut is always visible", () => {
  for (const [url, expected] of [
    ["https://app.test/", "https://app.test/"],
    ["https://app.test", "https://app.test/"],
    ["https://app.test/a/b", "https://app.test/…"],
    ["https://app.test/?code=x", "https://app.test/…"],
    ["https://app.test/#access_token=x", "https://app.test/…"],
    ["https://user:pw@app.test/", "https://app.test/…"],
    ["https://app.test:48291/", "https://app.test:…/"],
    // Subdomains: common words tell sites apart, anything else is cut.
    ["https://mail.example.com/", "https://mail.example.com/"],
    ["https://hunter.example.com/", "https://….example.com/"],
    ["https://docs.hunter.example.com/", "https://….example.com/"],
    ["https://hunter.docs.example.com/", "https://….docs.example.com/"],
    ["https://hunter.github.io/", "https://….github.io/"],
    ["https://shop.example.com.au/x", "https://shop.example.com.au/…"],
    ["https://hunter.example.co.uk/", "https://….example.co.uk/"],
    ["https://hunter.unlisted.zz/", "https://….unlisted.zz/"],
    // Hosts nobody registers publicly.
    ["http://hunter/", "http://…/"],
    ["http://hunter.local/", "http://….local/"],
    ["http://hunter.onion/", "http://….onion/"],
    ["http://2130706499/", "http://…/"],
    ["http://10.1.2.3:8080/", "http://…:…/"],
    ["http://[2001:db8::1]/", "http://…/"],
    ["http://localhost:3000/x", "http://localhost:3000/…"],
    ["http://127.0.0.1:3000/", "http://127.0.0.1:3000/"],
    // Other schemes.
    ["about:blank", "about:blank"],
    ["about:blank#hunter", "about:…"],
    ["about:hunter", "about:…"],
    ["chrome://newtab/", "chrome://newtab/"],
    ["chrome://hunter/", "chrome:…"],
    ["chrome-extension://hunter/page.html?t=x", "chrome-extension:…"],
    ["file:///C:/hunter.txt", "file:…"],
    ["data:text/html,hunter", "data:…"],
    ["blob:https://app.test/hunter", "blob:…"],
    ["view-source:https://app.test/?code=hunter", "view-source:…"],
    ["web+hunter:hunter", "…"],
    ["hunter:", "…"],
    ["ws://hunter.test/", "…"],
    ["not an address", "…"],
    ["", ""],
    [undefined, ""],
    [{ hunter: 1 }, ""],
  ])
    assert.equal(siteOnly(url), expected, String(url));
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
    [{ id: 9, url: "https://docs.test/…", windowId: 1, active: true, incognito: false, browser: "chrome", leasedBy }],
  );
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
    events: [dialog, { ...popup, url: "https://idp.test/…" }],
  });
  assert.equal(reduceEnv(undefined), undefined);
});

test("the acted tab is named by site only, and not at all when its host is cut", () => {
  assert.deepEqual(reduceTabMeta({ url: "https://m.test/hunter", title: "hunter" }), { url: "https://m.test/…", title: "" });
  assert.equal(reduceTabMeta({ url: "https://hunter.github.io/", title: "x" }), undefined);
  assert.equal(reduceTabMeta({ url: "chrome://settings/", title: "x" }), undefined);
  assert.equal(reduceTabMeta(undefined), undefined);
});
