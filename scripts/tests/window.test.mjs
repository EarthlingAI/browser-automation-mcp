// The character budget: which part of a pruned tree is shown, what is said
// about the rest, and how the rest is reached.

import test from "node:test";
import assert from "node:assert/strict";
import { serializeTree, windowTree } from "../../dist/test-exports.mjs";

const flatten = (n) => [n, ...(n.children ?? []).flatMap(flatten)];
const refs = (tree) => flatten(tree).map((n) => n.ref);

/** root > 3 sections of 10 paragraphs, each about 40 characters. */
const page = () => ({
  ref: "r",
  role: "WebArea",
  name: "Page",
  children: [0, 1, 2].map((s) => ({
    ref: `s${s}`,
    role: "region",
    name: `Section ${s}`,
    children: Array.from({ length: 10 }, (_, i) => ({
      ref: `p${s}${i}`,
      role: "text",
      name: `Paragraph ${s}-${i} says something`,
    })),
  })),
});

test("a page within the budget is returned whole, with nothing reported", () => {
  const tree = page();
  const out = windowTree(tree, { maxChars: 100_000 });
  assert.equal(out.tree, tree);
  assert.equal(out.truncated, undefined);
});

test("a longer page is cut in document order, inside the budget", () => {
  const out = windowTree(page(), { maxChars: 600 });
  const all = refs(page());
  const shown = refs(out.tree);
  assert.deepEqual(shown, all.slice(0, shown.length));
  assert.ok(serializeTree(out.tree).length <= 600);
  assert.deepEqual(out.truncated, {
    shown: shown.length,
    total: all.length,
    continue_from: all[shown.length],
  });
});

test("continuing from each cut reads every node exactly once, whatever the budget", () => {
  for (const maxChars of [1, 150, 600, 1000]) {
    const seen = [];
    let from;
    for (let part = 0; part < 100; part++) {
      const out = windowTree(page(), { maxChars, from });
      const shown = refs(out.tree);
      seen.push(...(from ? shown.slice(shown.indexOf(from)) : shown));
      from = out.truncated?.continue_from;
      if (!from) break;
    }
    assert.deepEqual(seen, refs(page()), `maxChars ${maxChars}`);
  }
});

test("a continued part repeats the ancestors of where it starts", () => {
  const out = windowTree(page(), { maxChars: 100_000, from: "p15" });
  assert.deepEqual(refs(out.tree).slice(0, 4), ["r", "s1", "p15", "p16"]);
});

test("a from ref that is not in the tree is reported, not guessed", () => {
  assert.equal(windowTree(page(), { maxChars: 600, from: "gone" }), undefined);
});

test("find returns each match with its neighbours and ancestors, page-wide", () => {
  const out = windowTree(page(), { maxChars: 600, find: "PARAGRAPH  2-5" });
  assert.equal(out.matches, 1);
  assert.deepEqual(refs(out.tree), ["r", "s2", "p23", "p24", "p25", "p26", "p27"]);
  assert.equal(out.truncated, undefined, "a complete result is not a cut one");
});

test("find also reads values and collapsed table cells", () => {
  const tree = {
    ref: "r",
    role: "WebArea",
    children: [
      { ref: "i", role: "textbox", name: "City", value: "Sydney" },
      { ref: "w", role: "row", values: ["Tuvalu", "11,000"] },
    ],
  };
  assert.equal(windowTree(tree, { maxChars: 600, find: "sydney" }).matches, 1);
  assert.equal(windowTree(tree, { maxChars: 600, find: "11,000" }).matches, 1);
});

test("a find with no match returns the page line alone and says 0", () => {
  const out = windowTree(page(), { maxChars: 600, find: "absent" });
  assert.equal(out.matches, 0);
  assert.deepEqual(refs(out.tree), ["r"]);
});

test("a find with more matches than fit continues from the first left out", () => {
  const first = windowTree(page(), { maxChars: 600, find: "paragraph" });
  assert.equal(first.matches, 30);
  assert.ok(first.truncated);
  const next = windowTree(page(), {
    maxChars: 600,
    find: "paragraph",
    from: first.truncated.continue_from,
  });
  assert.ok(next.matches < 30, "counts from where it continues");
});

test("a find cut between a match and its neighbours continues with those neighbours", () => {
  const tree = {
    ref: "r",
    role: "WebArea",
    children: [
      { ref: "a", role: "text", name: "before" },
      { ref: "label", role: "text", name: "Total due" },
      { ref: "value", role: "textbox", value: "4".repeat(300) },
      { ref: "after", role: "text", name: "per month" },
      ...Array.from({ length: 9 }, (_, i) => ({ ref: `x${i}`, role: "text", name: `other ${i}` })),
    ],
  };
  const first = windowTree(tree, { maxChars: 330, find: "total due" });
  assert.equal(first.truncated.continue_from, "value");
  const next = windowTree(tree, { maxChars: 400, find: "total due", from: "value" });
  assert.deepEqual(refs(next.tree), ["r", "value", "after"]);
  assert.equal(next.matches, 0, "the match itself was in the part before");
  assert.equal(next.resumed, true);
});

test("following a find to its end shows all of it once, whatever the budget", () => {
  const all = refs(windowTree(page(), { maxChars: 100_000, find: "-5" }).tree).filter((r) => r[0] === "p");
  for (const maxChars of [90, 150, 200, 300]) {
    const seen = [];
    let from;
    do {
      const out = windowTree(page(), { maxChars, find: "-5", from });
      seen.push(...refs(out.tree).filter((r) => r[0] === "p"));
      from = out.truncated?.continue_from;
    } while (from);
    assert.deepEqual(seen, all, `maxChars ${maxChars}`);
  }
});

test("a table says how many of its rows are shown; a nested table's rows are its own", () => {
  const rows = (prefix, n) =>
    Array.from({ length: n }, (_, i) => ({
      ref: `${prefix}${i}`,
      role: "row",
      values: ["name", "a value of some length"],
    }));
  const tree = {
    ref: "r",
    role: "WebArea",
    children: [
      {
        ref: "outer",
        role: "table",
        children: [
          {
            ref: "o0",
            role: "row",
            children: [
              {
                ref: "c",
                role: "cell",
                children: [{ ref: "inner", role: "table", children: rows("i", 20) }],
              },
            ],
          },
        ],
      },
    ],
  };
  const out = windowTree(tree, { maxChars: 600 });
  const byRef = new Map(flatten(out.tree).map((n) => [n.ref, n]));
  assert.equal(byRef.get("outer").rowsShown, undefined);
  assert.equal(byRef.get("inner").rowsShown.total, 20);
  assert.ok(byRef.get("inner").rowsShown.shown < 20);
  assert.ok(serializeTree(out.tree).length <= 600, "the rows note is inside the budget");
});

// ── the budget holds whatever one node says ──────────────────────────────────

const leaf = (ref, over = {}) => ({ ref, role: "text", name: ref, ...over });
const deep = (levels, name, child) =>
  Array.from({ length: levels }).reduceRight(
    (inner, _, i) => ({ ref: `d${i}`, role: "region", name: name(i), children: [inner] }),
    child,
  );

const HOSTILE = {
  "one text longer than any budget": leaf("x", { name: "word ".repeat(30_000) }),
  "a long name and a long value": leaf("x", {
    role: "textbox",
    name: "n".repeat(5000),
    value: "v ".repeat(5000),
  }),
  "text that doubles when quoted": leaf("x", { name: '"'.repeat(9000) }),
  "text of surrogate pairs": leaf("x", { name: "😀".repeat(9000) }),
  "many collapsed values": leaf("x", {
    role: "row",
    values: Array.from({ length: 5000 }, (_, i) => `value ${i}`),
  }),
  "one long value among many": leaf("x", {
    role: "row",
    values: ["a", "b".repeat(20_000), "c"],
  }),
  "deep ancestors with long names": deep(12, () => "ancestor ".repeat(100), leaf("x")),
  "ancestors deeper than the budget": deep(400, (i) => `level ${i}`, leaf("x")),
  "both at once": deep(60, () => "a".repeat(500), leaf("x", { name: "z ".repeat(60_000) })),
};

for (const [what, node] of Object.entries(HOSTILE)) {
  test(`the outline stays inside its budget and reading goes on: ${what}`, () => {
    const tree = {
      ref: "r",
      role: "WebArea",
      name: "Title ".repeat(1000),
      children: [leaf("first"), node, leaf("last")],
    };
    const all = refs(tree);
    for (const maxChars of [2000, 2777, 25_000, 100_000])
      for (const fieldChars of [1000, maxChars]) {
        const label = `maxChars ${maxChars}, fieldChars ${fieldChars}`;
        const read = [];
        let from;
        for (let part = 0; part <= all.length; part++) {
          const out = windowTree(tree, { maxChars, fieldChars, from });
          const text = serializeTree(out.tree, fieldChars);
          assert.ok(text.length <= maxChars, `${label}: ${text.length}`);
          const shown = refs(out.tree);
          for (const ref of shown) assert.ok(text.includes(`[ref=${ref}]`), `${label}: ${ref}`);
          if (from) assert.ok(shown.includes(from), `${label}: ${from} is shown`);
          read.push(...(from ? shown.slice(shown.indexOf(from)) : shown));
          const next = out.truncated?.continue_from;
          if (!next) {
            from = undefined;
            break;
          }
          assert.notEqual(next, from, `${label}: no progress at ${next}`);
          from = next;
        }
        assert.equal(from, undefined, `${label}: finishes`);
        assert.deepEqual(read, all, `${label}: every node once`);
      }
  });
}

test("a node too long for the budget is named", () => {
  const tree = { ref: "r", role: "WebArea", children: [leaf("x", { name: "word ".repeat(3000) })] };
  assert.equal(windowTree(tree, { maxChars: 2000, fieldChars: 2000, from: "x" }).cut, "x");
});

test("a budget of exactly the outline's length shows all of it", () => {
  const tree = { ref: "r", role: "WebArea", children: [{ ref: "t", role: "table", children: [leaf("x", { role: "row" })] }] };
  const text = serializeTree(tree);
  assert.equal(windowTree(tree, { maxChars: text.length }).tree, tree);
  assert.ok(windowTree(tree, { maxChars: text.length - 1 }).truncated);
});

test("ancestors left out for room are counted, and the page stays", () => {
  const tree = {
    ref: "r",
    role: "WebArea",
    name: "Page",
    children: [deep(400, (i) => `level ${i}`, leaf("x"))],
  };
  const out = windowTree(tree, { maxChars: 2000, from: "x" });
  const shown = refs(out.tree);
  assert.equal(shown[0], "r");
  assert.deepEqual(shown.slice(-2), ["d399", "x"], "the nearest are kept");
  assert.equal(out.skipped, refs(tree).length - shown.length);
});
