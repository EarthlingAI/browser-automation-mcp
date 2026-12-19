// browser_navigate_back target choice (browser-extension/history.js).
//
// The extension reads the tab's history through CDP Page.getNavigationHistory
// and goes to exactly the previous entry, so entries the agent created without
// a user gesture are never skipped. Self-contained ESM, loaded through a data:
// URL like engine-guard.js so the extension folder needs no package.json.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../../browser-extension/history.js"), "utf8");
const H = await import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);

const e = (id, url) => ({ id, url, title: "" });
const BLANK = e(1, "about:blank");
const A = e(2, "https://example.test/a");
const B = e(3, "https://other.test/b");

test("goes to the immediately previous entry, never skipping one", () => {
  // The defect: Back skipped A (no user gesture) and landed on the blank page.
  const pick = H.pickBackEntry({ currentIndex: 2, entries: [BLANK, A, B] });
  assert.deepEqual(pick, { entry: A, index: 1 });
});

test("crosses origins", () => {
  const pick = H.pickBackEntry({ currentIndex: 1, entries: [B, A] });
  assert.equal(pick.entry, B);
});

test("works from the middle of history (after a forward-able back)", () => {
  const C = e(4, "https://example.test/c");
  const pick = H.pickBackEntry({ currentIndex: 2, entries: [A, B, C, e(5, "https://x.test/")] });
  assert.equal(pick.entry, B);
});

test("first entry has no earlier page", () => {
  assert.deepEqual(H.pickBackEntry({ currentIndex: 0, entries: [A] }), { none: true, reason: "first_entry" });
});

test("only the tab's initial blank page before this one counts as no earlier page", () => {
  assert.deepEqual(H.pickBackEntry({ currentIndex: 1, entries: [BLANK, A] }), {
    none: true,
    reason: "only_blank_before",
  });
  // A run of leading blanks is still the placeholder.
  assert.equal(H.pickBackEntry({ currentIndex: 2, entries: [BLANK, e(9, ""), A] }).none, true);
});

test("a blank page navigated to after a real page is a valid target", () => {
  const pick = H.pickBackEntry({ currentIndex: 2, entries: [A, e(7, "about:blank"), B] });
  assert.equal(pick.index, 1);
});

test("malformed or empty history reads as no earlier page", () => {
  assert.equal(H.pickBackEntry({}).none, true);
  assert.equal(H.pickBackEntry({ currentIndex: 3, entries: [] }).none, true);
  assert.equal(H.pickBackEntry(null).none, true);
});

test("isBlankEntry recognises the placeholder forms only", () => {
  for (const url of ["", "about:blank", "about:blank#x", "about:blank?y"]) assert.equal(H.isBlankEntry({ url }), true, url);
  for (const url of ["about:srcdoc", "https://example.test/", "data:text/html,"]) assert.equal(H.isBlankEntry({ url }), false, url);
});

test("no-earlier-page message is actionable and names no product", () => {
  assert.equal(H.NO_EARLIER_PAGE, "no_earlier_page");
  for (const reason of ["first_entry", "only_blank_before", "unreadable"]) {
    const m = H.noEarlierPageMessage(reason);
    assert.match(m, /^No earlier page to go back to/);
    assert.match(m, /Nothing was changed/);
    assert.match(m, /browser_navigate/);
    assert.doesNotMatch(m, /chrome|earthling/i);
  }
  assert.match(H.noEarlierPageMessage("only_blank_before"), /initial blank page/);
});
