// Wire-shape verification for the two new ExtCommands. Mocks the daemon and
// asserts that runUnifiedCapture sends exactly the right payload — including
// the full VISUAL_CONSTANTS object on the annotate_image hop.

import test from "node:test";
import assert from "node:assert/strict";
import {
  BridgeSession,
  runUnifiedCapture,
  VISUAL_CONSTANTS,
} from "../../dist/test-exports.mjs";

function makeCtx(daemonResponses) {
  const calls = [];
  const responses = [...daemonResponses];
  const daemon = {
    sessionId: "test-snapshot-capture",
    takeEnv: () => undefined,
    peekEnv: () => undefined,
    async exec(tabId, command) {
      calls.push({ tabId, command });
      if (responses.length === 0) {
        throw new Error(`unexpected daemon.exec call: ${command.kind}`);
      }
      return responses.shift();
    },
  };
  return { ctx: { daemon, session: new BridgeSession() }, calls };
}

const TREE_ONE_BUTTON = {
  role: "WebArea",
  name: "T",
  depth: 0,
  cssViewport: { w: 1024, h: 768 },
  children: [
    {
      nodeId: "1",
      role: "button",
      name: "Click me",
      depth: 1,
      rect: { x: 100, y: 200, w: 120, h: 40 },
      inViewport: true,
      children: [],
    },
  ],
};

test("snapshot_capture command carries the unified-capture options verbatim", async () => {
  const { ctx, calls } = makeCtx([
    {
      tree: TREE_ONE_BUTTON,
      screenshot: { format: "jpeg", dataBase64: "raw", resizedTo: undefined },
      cssViewport: { w: 1024, h: 768 },
    },
    { format: "jpeg", dataBase64: "annotated" },
  ]);
  ctx.session.lastLeasedTab = 11;
  // Round 7: no `format` arg — derived from save_to_path (false → JPEG).
  await runUnifiedCapture(ctx, 11, {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: false,
    screenshot: "annotated",
    quality: 85,
    maxWidth: 1600,
    save_to_path: false,
    withTree: true,
  });
  const cap = calls[0].command;
  assert.equal(cap.kind, "snapshot_capture");
  assert.equal(cap.withTree, true);
  assert.equal(cap.withScreenshot, true);
  assert.equal(cap.viewportOnly, false);
  // Format defaults to jpeg when save_to_path:false (no extension to infer from).
  assert.equal(cap.format, "jpeg");
  assert.equal(cap.quality, 85);
  assert.equal(cap.maxWidth, 1600);
});

test("annotate_image command carries imageBase64, rects, cssViewport, and the full constants", async () => {
  const { ctx, calls } = makeCtx([
    {
      tree: TREE_ONE_BUTTON,
      screenshot: { format: "jpeg", dataBase64: "raw-bytes", resizedTo: undefined },
      cssViewport: { w: 1024, h: 768 },
    },
    { format: "jpeg", dataBase64: "annotated-bytes" },
  ]);
  ctx.session.lastLeasedTab = 11;
  await runUnifiedCapture(ctx, 11, {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: true,
    screenshot: "annotated",
    quality: 70,
    save_to_path: false,
    withTree: true,
  });
  assert.equal(calls.length, 2);
  const ann = calls[1].command;
  assert.equal(ann.kind, "annotate_image");
  assert.equal(ann.imageBase64, "raw-bytes");
  // Format flows through both hops — inferred from save_to_path:false → jpeg.
  assert.equal(ann.format, "jpeg");
  assert.deepEqual(ann.cssViewport, { w: 1024, h: 768 });
  assert.ok(Array.isArray(ann.rects));
  assert.ok(ann.rects.length >= 1, "should have at least the button ref");
  const firstRect = ann.rects[0];
  assert.ok(firstRect.ref);
  assert.equal(firstRect.rect.x, 100);
  assert.equal(firstRect.rect.y, 200);
  assert.equal(firstRect.rect.w, 120);
  assert.equal(firstRect.rect.h, 40);
  // Round 7: each rect carries a drawStroke flag (containment suppression).
  assert.equal(typeof firstRect.drawStroke, "boolean");
  // Constants must match the bridge-side source of truth — a missing key
  // would surface as undefined paint mid-draw on the extension side.
  for (const k of Object.keys(VISUAL_CONSTANTS)) {
    assert.equal(ann.constants[k], VISUAL_CONSTANTS[k], `constants.${k} mismatch`);
  }
});

test("screenshot:\"off\" → only one hop (no annotate_image)", async () => {
  const { ctx, calls } = makeCtx([
    { tree: TREE_ONE_BUTTON, screenshot: undefined, cssViewport: { w: 1024, h: 768 } },
  ]);
  ctx.session.lastLeasedTab = 1;
  const out = await runUnifiedCapture(ctx, 1, {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: true,
    screenshot: "off",
    quality: 70,
    save_to_path: false,
    withTree: true,
  });
  assert.equal(calls.length, 1);
  assert.equal(out.image, undefined);
  assert.ok(out.payload.tree);
});

// ─── scale formula regression test ─────────────────────────────────
//
// Mirrors the production scale formula in
// `browser-extension/background.js::doAnnotateImage`:
//
//   if (c.maxWidth && bmp.width > c.maxWidth) {
//     imgW = c.maxWidth;
//     imgH = Math.round(bmp.height * c.maxWidth / bmp.width);
//   }
//   scaleX = imgW / cssViewport.w;
//   scaleY = imgH / cssViewport.h;
//
// Pixel-coords for a rect at (cssX, cssY) land at
// (Math.round(cssX * scaleX), Math.round(cssY * scaleY)). KEEP IN SYNC.
// The production code is 5 lines and lives in a service worker that can't
// easily import shared modules — so we duplicate intentionally and rely on
// this matrix + the live-test gate to catch drift.
function computeScale({ cssViewport, bmpW, bmpH, maxWidth }) {
  let imgW = bmpW;
  let imgH = bmpH;
  if (maxWidth && bmpW > maxWidth) {
    imgW = maxWidth;
    imgH = Math.round(bmpH * (maxWidth / bmpW));
  }
  const cssW = cssViewport && cssViewport.w > 0 ? cssViewport.w : imgW;
  const cssH = cssViewport && cssViewport.h > 0 ? cssViewport.h : imgH;
  return { scaleX: imgW / cssW, scaleY: imgH / cssH, imgW, imgH };
}

test("scale formula: badge coords are pixel-accurate across DPR × maxWidth combinations", () => {
  const cases = [
    {
      name: "(a) DPR=1, no resize",
      cssViewport: { w: 1920, h: 1080 },
      bmpW: 1920,
      bmpH: 1080,
      maxWidth: undefined,
      expectedScaleX: 1,
      expectedScaleY: 1,
      probe: { cssX: 100, cssY: 200, expCanvasX: 100, expCanvasY: 200 },
    },
    {
      name: "(b) DPR=2, no resize",
      cssViewport: { w: 1920, h: 1080 },
      bmpW: 3840,
      bmpH: 2160,
      maxWidth: undefined,
      expectedScaleX: 2,
      expectedScaleY: 2,
      probe: { cssX: 100, cssY: 200, expCanvasX: 200, expCanvasY: 400 },
    },
    {
      name: "(c) DPR=0.8, maxWidth=1280 (the bug case)",
      cssViewport: { w: 2397, h: 1137 },
      bmpW: 1918, // = 2397 * 0.8
      bmpH: 909, // = 1137 * 0.8
      maxWidth: 1280,
      expectedScaleX: 1280 / 2397,
      expectedScaleY: Math.round(909 * (1280 / 1918)) / 1137,
      probe: {
        cssX: 1352,
        cssY: 12,
        expCanvasX: Math.round(1352 * (1280 / 2397)),
        expCanvasY: Math.round(12 * (Math.round(909 * (1280 / 1918)) / 1137)),
      },
    },
    {
      name: "(d) DPR=1, maxWidth=640",
      cssViewport: { w: 1280, h: 960 },
      bmpW: 1280,
      bmpH: 960,
      maxWidth: 640,
      expectedScaleX: 0.5,
      expectedScaleY: 0.5,
      probe: { cssX: 1000, cssY: 800, expCanvasX: 500, expCanvasY: 400 },
    },
    {
      name: "(e) DPR=2, maxWidth=1024",
      cssViewport: { w: 1024, h: 768 },
      bmpW: 2048,
      bmpH: 1536,
      maxWidth: 1024,
      expectedScaleX: 1,
      expectedScaleY: 1,
      probe: { cssX: 256, cssY: 64, expCanvasX: 256, expCanvasY: 64 },
    },
  ];
  for (const c of cases) {
    const { scaleX, scaleY } = computeScale(c);
    assert.ok(
      Math.abs(scaleX - c.expectedScaleX) < 1e-6,
      `${c.name} scaleX: expected ${c.expectedScaleX}, got ${scaleX}`,
    );
    assert.ok(
      Math.abs(scaleY - c.expectedScaleY) < 1e-6,
      `${c.name} scaleY: expected ${c.expectedScaleY}, got ${scaleY}`,
    );
    const canvasX = Math.round(c.probe.cssX * scaleX);
    const canvasY = Math.round(c.probe.cssY * scaleY);
    assert.ok(
      Math.abs(canvasX - c.probe.expCanvasX) < 1.5,
      `${c.name} canvasX: expected ${c.probe.expCanvasX}, got ${canvasX}`,
    );
    assert.ok(
      Math.abs(canvasY - c.probe.expCanvasY) < 1.5,
      `${c.name} canvasY: expected ${c.probe.expCanvasY}, got ${canvasY}`,
    );
  }
});

test("scale formula: empty cssViewport falls back to identity scale", () => {
  const { scaleX, scaleY } = computeScale({
    cssViewport: { w: 0, h: 0 },
    bmpW: 1280,
    bmpH: 720,
    maxWidth: undefined,
  });
  assert.equal(scaleX, 1);
  assert.equal(scaleY, 1);
});

// ─── tri-state screenshot mode (Round 10) ───────────────────────────
//
// Promoted `screenshot` from boolean to enum: "off" | "annotated" | "raw".
// Each value must drive runUnifiedCapture down a distinct path:
//   "off"        → no screenshot hop, no image in result
//   "annotated"  → screenshot hop + annotate hop, image carries badged bytes
//   "raw"        → screenshot hop only, image carries raw captured bytes
//                  (no annotate_image round trip even though refs exist)

test("screenshot:\"off\" → snapshot_capture hop sets withScreenshot:false, no image returned", async () => {
  const { ctx, calls } = makeCtx([
    { tree: TREE_ONE_BUTTON, screenshot: undefined, cssViewport: { w: 1024, h: 768 } },
  ]);
  ctx.session.lastLeasedTab = 1;
  const out = await runUnifiedCapture(ctx, 1, {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: false,
    screenshot: "off",
    quality: 70,
    save_to_path: false,
    withTree: true,
  });
  assert.equal(calls.length, 1, "only the snapshot_capture hop should fire");
  assert.equal(calls[0].command.withScreenshot, false);
  assert.equal(out.image, undefined, "no image block on screenshot:\"off\"");
  assert.ok(out.payload.tree, "tree still returns");
  // CP3: the tree is now the compact indented-text outline (a string), not a
  // nested JSON object, and structured meta is surfaced separately.
  assert.equal(typeof out.payload.tree, "string", "tree is the compact text outline");
  assert.match(
    out.payload.tree,
    /- button "Click me" \[ref=1\]/,
    "outline carries the button line with its ref",
  );
  assert.ok(out.payload.meta, "structured meta is surfaced separately from the tree");
  assert.equal(typeof out.payload.meta.total_candidates, "number", "meta keeps total_candidates");
});

test("screenshot:\"annotated\" → 2 hops, image carries annotated bytes", async () => {
  const { ctx, calls } = makeCtx([
    {
      tree: TREE_ONE_BUTTON,
      screenshot: { format: "jpeg", dataBase64: "raw-bytes", resizedTo: undefined },
      cssViewport: { w: 1024, h: 768 },
    },
    { format: "jpeg", dataBase64: "annotated-bytes" },
  ]);
  ctx.session.lastLeasedTab = 2;
  const out = await runUnifiedCapture(ctx, 2, {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: false,
    screenshot: "annotated",
    quality: 70,
    save_to_path: false,
    withTree: true,
  });
  assert.equal(calls.length, 2, "snapshot_capture + annotate_image");
  assert.equal(calls[0].command.withScreenshot, true);
  assert.equal(calls[1].command.kind, "annotate_image");
  assert.equal(out.image.data, "annotated-bytes", "image carries the annotated bytes");
});

test("screenshot:\"raw\" → 1 hop only, image carries the raw capture bytes (no annotate)", async () => {
  // The discriminator: refs are present (TREE_ONE_BUTTON has an interactive
  // button) so a buggy gate that fires the annotate hop on \"refs > 0\" would
  // round-trip a second time. Round 10 gates on the enum value, not refs.
  const { ctx, calls } = makeCtx([
    {
      tree: TREE_ONE_BUTTON,
      screenshot: { format: "jpeg", dataBase64: "raw-bytes", resizedTo: undefined },
      cssViewport: { w: 1024, h: 768 },
    },
  ]);
  ctx.session.lastLeasedTab = 3;
  const out = await runUnifiedCapture(ctx, 3, {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: false,
    screenshot: "raw",
    quality: 70,
    save_to_path: false,
    withTree: true,
  });
  assert.equal(calls.length, 1, "annotate_image must NOT fire on screenshot:\"raw\"");
  assert.equal(calls[0].command.withScreenshot, true);
  assert.equal(out.image.data, "raw-bytes", "image carries the unannotated capture bytes");
  assert.ok(out.payload.tree, "tree still returns alongside the raw image");
});

// ── scope (per-call subtree drill-down) ──────────────────────────────────────

const TREE_NESTED = {
  nodeId: "root",
  role: "WebArea",
  name: "T",
  depth: 0,
  cssViewport: { w: 1024, h: 768 },
  children: [
    {
      nodeId: "10",
      role: "region",
      name: "Sidebar",
      depth: 1,
      inViewport: true,
      children: [
        { nodeId: "11", role: "button", name: "Menu", depth: 2, inViewport: true, children: [] },
      ],
    },
    {
      nodeId: "20",
      role: "region",
      name: "Main",
      depth: 1,
      inViewport: true,
      children: [
        { nodeId: "21", role: "button", name: "Go", depth: 2, inViewport: true, children: [] },
        { nodeId: "f1:5", role: "button", name: "InFrame", depth: 2, inViewport: true, children: [] },
      ],
    },
  ],
};

function treeOpts(extra = {}) {
  return {
    detail: "standard",
    maxChars: 25_000,
    viewportOnly: false,
    screenshot: "off",
    quality: 70,
    save_to_path: false,
    withTree: true,
    ...extra,
  };
}

test("scope selects the raw subtree: out-of-scope refs absent, meta.scope surfaced", async () => {
  const { ctx } = makeCtx([{ tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } }]);
  ctx.session.lastLeasedTab = 7;
  ctx.session.lastSnapshotTabId = 7; // scope requires a prior snapshot of the SAME tab
  const out = await runUnifiedCapture(ctx, 7, treeOpts({ scope: "20" }));
  assert.match(out.payload.tree, /\[ref=21\]/, "in-scope child present");
  assert.ok(!out.payload.tree.includes("[ref=11]"), "out-of-scope node must be absent");
  assert.ok(!out.payload.tree.includes("Sidebar"), "out-of-scope region must be absent");
  assert.equal(out.payload.meta.scope, "20");
  // lastSnapshotRefs is scope-only (the annotation-hop rect source).
  assert.ok(ctx.session.lastSnapshotRefs.has("21"));
  assert.ok(!ctx.session.lastSnapshotRefs.has("11"));
});

test("scope accepts an fN: ref (cross-origin splice)", async () => {
  const { ctx } = makeCtx([{ tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } }]);
  ctx.session.lastLeasedTab = 7;
  ctx.session.lastSnapshotTabId = 7;
  const out = await runUnifiedCapture(ctx, 7, treeOpts({ scope: "f1:5", includeCrossOriginFrames: true }));
  assert.match(out.payload.tree, /InFrame/);
  assert.equal(out.payload.meta.scope, "f1:5");
});

test("a scoped snapshot does NOT update the diff baseline (lastPrunedTree)", async () => {
  const { ctx } = makeCtx([
    { tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } },
    { tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } },
  ]);
  ctx.session.lastLeasedTab = 7;
  // Full snapshot establishes the baseline…
  await runUnifiedCapture(ctx, 7, treeOpts());
  const baseline = ctx.session.lastPrunedTree;
  assert.ok(baseline, "full snapshot must set the baseline");
  // …a scoped snapshot must leave it untouched.
  await runUnifiedCapture(ctx, 7, treeOpts({ scope: "20" }));
  assert.equal(ctx.session.lastPrunedTree, baseline, "scoped snapshot must not replace the baseline");
  assert.equal(ctx.session.lastPrunedTreeTabId, 7);
});

test("scope not found → actionable error naming the recovery paths", async () => {
  const { ctx } = makeCtx([{ tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } }]);
  ctx.session.lastLeasedTab = 7;
  ctx.session.lastSnapshotTabId = 7;
  await assert.rejects(
    runUnifiedCapture(ctx, 7, treeOpts({ scope: "999" })),
    (err) => {
      assert.match(err.message, /scope ref 999 not found/);
      assert.match(err.message, /removed/);
      assert.match(err.message, /includeCrossOriginFrames/);
      assert.match(err.message, /without 'scope'/);
      return true;
    },
  );
});

// Cross-tab guard: page-side ids are per-tab and collide across tabs, so a
// scope ref from another tab (or with no prior snapshot at all) must error
// loudly instead of silently scoping to the wrong element.
test("scope on a tab that was not last-snapshotted → cross-tab error, no silent wrong subtree", async () => {
  const { ctx } = makeCtx([{ tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } }]);
  ctx.session.lastLeasedTab = 7;
  ctx.session.lastSnapshotTabId = 3; // ref "20" was minted on tab 3
  await assert.rejects(
    runUnifiedCapture(ctx, 7, treeOpts({ scope: "20" })),
    (err) => {
      assert.match(err.message, /tab 3/);
      assert.match(err.message, /browser_snapshot on tab 7 first/);
      return true;
    },
  );
});

test("scope with no prior snapshot at all → actionable error", async () => {
  const { ctx } = makeCtx([{ tree: TREE_NESTED, screenshot: undefined, cssViewport: { w: 1024, h: 768 } }]);
  ctx.session.lastLeasedTab = 7;
  await assert.rejects(
    runUnifiedCapture(ctx, 7, treeOpts({ scope: "20" })),
    /no tab/,
  );
});

// ── maxChars, from, find: what is shown, and the NOTE that says the rest ─────

const longPage = (extra = []) => ({
  nodeId: "root",
  role: "WebArea",
  name: "T",
  depth: 0,
  cssViewport: { w: 1024, h: 768 },
  children: [
    ...Array.from({ length: 100 }, (_, i) => ({
      nodeId: String(i + 1),
      role: "button",
      name: `Button number ${i + 1}`,
      depth: 1,
      rect: { x: 0, y: i * 20, w: 100, h: 18 },
      inViewport: i < 38,
      children: [],
    })),
    ...extra,
  ],
});

const capture = (ctx, extra) => {
  ctx.session.lastLeasedTab = 7;
  ctx.session.lastSnapshotTabId ??= 7;
  return runUnifiedCapture(ctx, 7, treeOpts(extra));
};
const pageCtx = (tree) =>
  makeCtx([{ tree, screenshot: undefined, cssViewport: { w: 1024, h: 768 } }]).ctx;

test("an over-budget page leads with a NOTE giving the ref to continue from", async () => {
  const out = await capture(pageCtx(longPage()), { maxChars: 2000 });
  const [note, ...outline] = out.payload.tree.split("\n");
  const { shown, total, continue_from } = out.payload.meta.truncated;
  assert.equal(total, 101);
  assert.equal(outline.length, shown);
  assert.ok(outline.join("\n").length <= 2000);
  assert.ok(note.startsWith(`NOTE: showing ${shown} of 101 nodes. Continue with from:"${continue_from}"`));
  assert.equal(out.payload.meta.notice, note.slice("NOTE: ".length));
});

test("refs that were not shown are still actable", async () => {
  const ctx = pageCtx(longPage());
  await capture(ctx, { maxChars: 2000 });
  assert.ok(ctx.session.lastSnapshotRefs.has("100"));
  assert.equal(ctx.session.lastPrunedTree.children.length, 100, "and the diff baseline is the whole page");
});

test("find reports its match count and says so when there is none", async () => {
  const hit = await capture(pageCtx(longPage()), { maxChars: 2000, find: "number 73" });
  assert.equal(hit.payload.meta.matches, 1);
  assert.match(hit.payload.tree, /Button number 73" \[ref=73\]/);
  const miss = await capture(pageCtx(longPage()), { maxChars: 2000, find: "absent" });
  assert.equal(miss.payload.meta.matches, 0);
  assert.match(miss.payload.tree, /^NOTE: 0 nodes contain "absent"/);
});

test("following a find's NOTE brings the value its part had no room for", async () => {
  const value = `${"9".repeat(890)}END`;
  const make = (id, name, extra = {}) => ({
    nodeId: id, role: "text", name, depth: 1, inViewport: true, children: [], ...extra,
  });
  const tree = longPage([
    make("199", "y".repeat(900)),
    make("200", `Total due ${"z".repeat(300)}`),
    make("201", "", { role: "textbox", value }),
  ]);
  const first = await capture(pageCtx(tree), { maxChars: 2000, find: "Total due" });
  assert.match(first.payload.tree, /Continue with from:"201", the same find/);
  assert.ok(!first.payload.tree.includes("END"));
  const next = await capture(pageCtx(tree), { maxChars: 2000, find: "Total due", from: "201" });
  assert.ok(next.payload.tree.includes(value));
  assert.match(next.payload.tree, /^NOTE: 0 nodes contain "Total due" from ref 201 on, after the rest/);
  assert.ok(!next.payload.tree.includes("Try fewer words"));
});

test("a from ref that left the page is an error naming the way back", async () => {
  await assert.rejects(
    capture(pageCtx(longPage()), { from: "999" }),
    /from ref 999 is not in this snapshot/,
  );
});

test("from on a tab that was not last-snapshotted → cross-tab error", async () => {
  const ctx = pageCtx(longPage());
  ctx.session.lastSnapshotTabId = 8;
  await assert.rejects(capture(ctx, { from: "5" }), /refs are per-tab/);
});

test("text cut for length is whole when scoped to its ref", async () => {
  const long = `${"word ".repeat(600)}END`;
  const paragraph = {
    nodeId: "200",
    role: "paragraph",
    depth: 1,
    inViewport: true,
    children: [
      { nodeId: "201", role: "text", name: long.slice(0, 1500), block: "200", depth: 2, inViewport: true, children: [] },
      { nodeId: "202", role: "text", name: long.slice(1500), block: "200", depth: 2, inViewport: true, children: [] },
    ],
  };
  const whole = await capture(pageCtx(longPage([paragraph])), {});
  assert.match(whole.payload.tree, /…" \(\+\d+ chars\) \[ref=201\]/);
  assert.ok(!whole.payload.tree.includes("END"));
  const scoped = await capture(pageCtx(longPage([paragraph])), { scope: "201" });
  assert.ok(scoped.payload.tree.includes(`${long}"`), "every fragment of the paragraph, uncut");
});

test("a node whose own text outgrows the budget says how to read it whole", async () => {
  const huge = (chars) =>
    longPage([
      { nodeId: "200", role: "textbox", name: "Log", value: "x".repeat(chars), depth: 1, inViewport: true, children: [] },
    ]);
  const fits = await capture(pageCtx(huge(40_000)), { scope: "200" });
  assert.ok(fits.payload.tree.split("\n").slice(1).join("\n").length <= 25_000);
  const [, maxChars] = fits.payload.tree.match(
    /^NOTE: ref 200 holds more .* scope:"200", maxChars:(\d+)\n/,
  );
  const whole = await capture(pageCtx(huge(40_000)), { scope: "200", maxChars: Number(maxChars) });
  assert.ok(whole.payload.tree.includes("x".repeat(40_000)));

  const never = await capture(pageCtx(huge(300_000)), { scope: "200", maxChars: 100_000 });
  assert.match(never.payload.tree, /^NOTE: ref 200 .* scope:"200", save_tree_to_path:true/);
  assert.match(never.payload.tree, /\[ref=200\] = "x+…" \(\+\d+ chars\)$/);
});

test("the maxChars a NOTE gives is enough even where the scope shows more than the node", async () => {
  // The text's scope is its whole block, whose other text is as long again.
  const texts = [30_000, 30_000].map((n, i) => ({
    nodeId: String(201 + i),
    role: i ? "link" : "text",
    name: "xy"[i].repeat(n),
    block: "200",
    depth: 2,
    inViewport: true,
    children: [],
  }));
  const tree = longPage([
    { nodeId: "200", role: "paragraph", depth: 1, inViewport: true, children: texts },
  ]);
  const cut = await capture(pageCtx(tree), { scope: "201", maxChars: 2000 });
  const [, maxChars] = cut.payload.tree.match(/scope:"201", maxChars:(\d+)/);
  const whole = await capture(pageCtx(tree), { scope: "201", maxChars: Number(maxChars) });
  assert.ok(whole.payload.tree.includes("x".repeat(30_000)));
  assert.ok(whole.payload.tree.includes("y".repeat(30_000)));
  assert.equal(whole.payload.meta.notice, undefined);
});

test("a NOTE's next call carries what this one needed to reach its refs", async () => {
  const more = { detail: "full", includeCrossOriginFrames: true, maxChars: 2000 };
  const page = await capture(pageCtx(longPage()), { ...more, viewportOnly: true, maxChars: 1000 });
  assert.match(
    page.payload.meta.notice,
    /Continue with from:"\d+", detail:"full", includeCrossOriginFrames:true, viewportOnly:true/,
  );
  const found = await capture(pageCtx(longPage()), { maxChars: 1000, find: "button" });
  assert.match(found.payload.meta.notice, /Continue with from:"\d+", the same find/);
  const field = { nodeId: "200", role: "textbox", name: "L", value: "x".repeat(9000), depth: 1, inViewport: true, children: [] };
  const cut = await capture(pageCtx(longPage([field])), { ...more, scope: "200" });
  assert.match(
    cut.payload.meta.notice,
    /scope:"200", detail:"full", includeCrossOriginFrames:true, maxChars:\d+/,
  );
});

test("enclosing nodes left out for room are said", async () => {
  let node = line(900, "Deep button");
  for (let i = 0; i < 300; i++)
    node = { nodeId: String(500 + i), role: "region", name: `Level ${i}`, depth: 1, inViewport: true, children: [node] };
  const out = await capture(pageCtx(longPage([node])), { maxChars: 2000, from: "900" });
  assert.match(out.payload.meta.notice, /\d+ enclosing nodes are left out above what is shown/);
});

test("ref badges that fail leave the picture bare and the tree returned", async () => {
  const { ctx } = makeCtx([
    { tree: longPage(), screenshot: { format: "jpeg", dataBase64: "raw" }, cssViewport: { w: 1024, h: 768 } },
  ]);
  const out = await capture(ctx, { screenshot: "annotated" });
  assert.match(out.payload.annotateError, /no ref badges/);
  assert.equal(out.image.data, "raw");
  assert.match(out.payload.tree, /Button number 1"/);
});

// ── an action whose changes do not fit ───────────────────────────────────────

const line = (id, name) => ({
  nodeId: String(id),
  role: "button",
  name,
  depth: 1,
  inViewport: true,
  children: [],
});
const HEADER = Array.from({ length: 60 }, (_, i) => line(1000 + i, `Header item number ${i}`));
const list = (from, word) => Array.from({ length: 100 }, (_, i) => line(from + i, `${word} result line ${i}`));

/** What the auto-snapshot after an action says: the page was `before`, now `after`. */
async function acted(before, after) {
  const page = (children) => ({ ...longPage(), children });
  const response = (children) => ({ tree: page(children), cssViewport: { w: 1024, h: 768 } });
  const { ctx } = makeCtx([response(before), response(after)]);
  await capture(ctx, { maxChars: 2000 });
  const { payload } = await capture(ctx, { maxChars: 2000, allowDiff: true });
  const lines = payload.tree.split("\n");
  const outline = lines.filter((l) => !l.startsWith("NOTE: ")).join("\n");
  assert.equal(payload.meta.mode, "full");
  assert.ok(outline.length <= 2000);
  return { note: lines[0], outline };
}

test("a list replaced below an unchanged header is shown, not the header", async () => {
  const { note, outline } = await acted([...HEADER, ...list(1, "Old")], [...HEADER, ...list(300, "New")]);
  assert.match(note, /Δ 100 added, 100 removed, 0 changed/);
  assert.match(note, /what it added starts at from:"300"; the first node it removed was button "Old result line 0"/);
  assert.match(outline, /New result line 0"/);
  assert.ok(!outline.includes("Header item"));
});

test("a list updated in place below an unchanged header is shown, not the header", async () => {
  const { note, outline } = await acted([...HEADER, ...list(1, "Old")], [...HEADER, ...list(1, "New")]);
  assert.match(note, /Δ 0 added, 0 removed, 100 changed/);
  assert.match(note, /what it changed at from:"1"/);
  assert.match(outline, /New result line 0"/);
  assert.ok(!outline.includes("Header item"));
});

test("an addition is shown, with an earlier change named beside it", async () => {
  const after = [...HEADER, ...list(1, "Old"), ...list(300, "New")];
  const { note, outline } = await acted([...HEADER, ...list(1, "Old")], after);
  assert.match(note, /shown from the first change: what it added starts at from:"300"/);
  assert.match(outline, /New result line 0"/);

  const both = await acted(
    [...HEADER, ...list(1, "Old")],
    [line(1000, "Header item now open"), ...HEADER.slice(1), ...list(1, "Old"), ...list(300, "New")],
  );
  assert.match(both.note, /added starts at from:"300"; what it changed at from:"1000"/);
  assert.match(both.outline, /Header item now open/);
});

test("a removal is said, and the page shown from the top", async () => {
  const long = Array.from({ length: 5 }, () => HEADER).flatMap((h, k) =>
    h.map((n) => line(Number(n.nodeId) + k * 100, n.name)),
  );
  const { note, outline } = await acted([...long, ...list(1, "Old")], long);
  assert.match(note, /Δ 0 added, 100 removed, 0 changed/);
  assert.match(note, /shown from the top: the first node it removed was button "Old result line 0" \[ref=1\]/);
  assert.match(outline, /Header item number 0"/);
});

test("badges are asked for only where the picture shows the element", async () => {
  const { ctx, calls } = makeCtx([
    {
      tree: longPage(),
      screenshot: { format: "jpeg", dataBase64: "raw" },
      cssViewport: { w: 1024, h: 768 },
    },
    { format: "jpeg", dataBase64: "annotated" },
  ]);
  await capture(ctx, { screenshot: "annotated" });
  const badged = calls[1].command.rects.map((r) => r.ref);
  assert.ok(badged.includes("38"));
  assert.ok(!badged.includes("40"));
});
