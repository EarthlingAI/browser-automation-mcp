// The rules for describing a tab a call was not about (src/bridge/other-tabs.ts).
// other-tab-secrets.test.mjs proves them end to end. Every secret is invented.

import test from "node:test";
import assert from "node:assert/strict";
import { siteOnly, safeTitle, reduceResult, reduceEnv, reduceTabMeta } from "../../dist/test-exports.mjs";

test("an address is reduced to its site, and a cut is always visible", () => {
  for (const [url, expected] of [
    ["https://app.test/", "https://app.test/"],
    ["https://app.test", "https://app.test/"],
    ["https://app.test:8443/a/b", "https://app.test:8443/…"],
    ["https://app.test/?code=x", "https://app.test/…"],
    ["https://app.test/#access_token=x", "https://app.test/…"],
    ["https://user:pw@app.test/", "https://app.test/…"],
    ["https://user@app.test/", "https://app.test/…"],
    ["about:blank", "about:blank"],
    ["about:blank#token", "about:…"],
    ["chrome://settings/passwords", "chrome://settings/…"],
    ["chrome-extension://abcdef/page.html?t=x", "chrome-extension://abcdef/…"],
    ["file:///C:/Users/me/secret.txt", "file:…"],
    ["data:text/html,secret", "data:…"],
    ["blob:https://app.test/uuid", "blob:…"],
    ["view-source:https://app.test/?code=x", "view-source:…"],
    ["not an address", "…"],
    ["", ""],
  ])
    assert.equal(siteOnly(url), expected, url);
});

test("titles lose code-like words", () => {
  for (const [title, expected] of [
    ["482913 is your Acme code", "… is your Acme code"],
    ["Your code is G-605172.", "Your code is …"],
    ["Use 739 204 to sign in", "Use … to sign in"],
    ["Use 739\u00a0204 to sign in", "Use … to sign in"],
    ["Use 12-34-56 now", "Use … now"],
    ["Code: 1 2 3 4 5 6", "Code: …"],
    ["Code (123) 456", "Code (…"],
    ["code:48291", "…"],
    ["12\u200b34\u200b56 code", "… code"],
    ["Enter WDJB-MJHT to continue", "Enter … to continue"],
    ["Enter BCDF GHJK", "Enter … …"],
    ["accounts.test/reset/tokenwords", "…"],
    ["https://app.test/x", "…"],
    ["cb?code=x", "…"],
    ["key aBcDeFgHiJ", "key …"],
    ["key abcdefghijklmnopqrstuvwxyz", "key …"],
    ["abcXYZ1234secret", "…"],
  ])
    assert.equal(safeTitle(title), expected, title);
});

test("ordinary titles stay readable", () => {
  for (const title of [
    "Inbox (12) - me@mail.test - Mail",
    "Pull requests · acme/widgets · GitHub",
    "What's new? | Docs",
    "Q&A: files and/or folders, Node.js and C#",
    "JavaScript - YouTubeMusic",
    "Größe der Datei – Übersicht",
    "設定 - ブラウザ",
    "Chapter 3 of 12",
    "",
  ])
    assert.equal(safeTitle(title), title);
});

test("results are reduced by what the call was about", () => {
  const previousActiveTab = { id: 4, title: "482913", url: "https://m.test/482913" };
  const own = { id: 9, url: "https://docs.test/a?b=1", title: "Own 2026" };
  assert.deepEqual(reduceResult({ type: "open_tab", url: own.url }, { ...own, previousActiveTab }), { ...own, previousActiveTab: { id: 4 } });
  assert.deepEqual(reduceResult({ type: "switch_tab", tabId: 9 }, { claimed: 9, previousActiveTab: null }), { claimed: 9, previousActiveTab: null });
  assert.deepEqual(
    reduceResult({ type: "exec", tabId: 9, command: { kind: "bring_to_front" } }, { broughtToFront: true, previousActiveTab }),
    { broughtToFront: true, previousActiveTab: { id: 4 } },
  );
  assert.deepEqual(reduceResult({ type: "list_tabs" }, [{ ...own, browser: "chrome" }]), [
    { id: 9, url: "https://docs.test/…", title: "Own …", browser: "chrome" },
  ]);
  // A page's own data is never rewritten, whatever it is shaped like.
  const evaluated = { previousActiveTab, url: own.url };
  assert.equal(reduceResult({ type: "exec", tabId: 9, command: { kind: "evaluate", expression: "x" } }, evaluated), evaluated);
  assert.equal(reduceResult({ type: "exec", tabId: 9, command: { kind: "bring_to_front" } }, null), null);
});

test("pop-up addresses and refused tabs are reduced; other events pass through", () => {
  const dialog = { kind: "dialog", type: "alert", message: "Saved 2026", disposition: "accept", wasArmed: false };
  const popup = { kind: "popup", tabId: 7, url: "https://idp.test/a?r=x", restoredFocus: true, leased: true };
  assert.deepEqual(reduceEnv({ userActed: true, events: [dialog, popup] }), {
    userActed: true,
    events: [dialog, { ...popup, url: "https://idp.test/…" }],
  });
  assert.equal(reduceEnv(undefined), undefined);
  assert.deepEqual(reduceTabMeta({ url: "https://m.test/x", title: "Mail 482913" }, false), { url: "https://m.test/…", title: "Mail …" });
  assert.deepEqual(reduceTabMeta({ url: "https://m.test/x", title: "Mail 482913" }, true), { url: "https://m.test/…", title: "" });
});
