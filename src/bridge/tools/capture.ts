/**
 * Unified capture orchestrator — the single core of every "look at the page"
 * call in this MCP. Shared by:
 *
 *   - `browser_snapshot`        (observe.ts)    — withTree:true; capture hop fires
 *                                                  when `screenshot !== "off"`.
 *   - `replaySnapshot` auto-snap (registry.ts)   — replays the last params verbatim
 *                                                  (withTree:true); save_to_path always off.
 *
 * The `withTree:false` path (tree-less raw capture) is still supported by this
 * function but has no tool caller today — kept as a deliberate capability of the
 * capture contract and pinned by a direct test in `replay.test.mjs`.
 *
 * Two extension hops:
 *
 *   1. `snapshot_capture` — atomic tree + screenshot in one debugger cycle.
 *      Eliminates the layout-shift race a sequential snapshot-then-screenshot
 *      would have on SPAs (Suno, ChatGPT) that fire hydration mid-call. The
 *      screenshot half fires only when `screenshot !== "off"`.
 *
 *   2. `annotate_image` (conditional) — only fired when `screenshot ===
 *      "annotated"` AND there's a tree AND `lastSnapshotRefs` is populated.
 *      The `screenshot:"raw"` mode (Round 10) skips this hop and lets the
 *      captured bytes flow straight through. Annotation runs in the SW's
 *      OffscreenCanvas (no page injection, no CSP exposure).
 *
 * Returns a `CaptureResult` shape: `{ payload, image? }`. `registry.ts`'s
 * `registerTool` wrapper detects the shape and extracts the image into a
 * native MCP image content block alongside the text payload.
 */

import {
  prune,
  type PrunedNode,
  type FrameSummary,
  type PruneMeta,
  RawNode,
} from "../../snapshot/prune";
import { field, FIELD_CHARS, LABEL_CHARS, serializeTree } from "../../snapshot/serialize";
import { diffTrees, type TreeDiff } from "../../snapshot/diff";
import { printedBy, seenUserText, type Printed } from "../../snapshot/seen";
import { windowTree } from "../../snapshot/window";
import type { TabId } from "../../protocol";
import {
  type ImagePayload,
  mergeRefsIntoRegistry,
  populateRefs,
  type ToolContext,
} from "../registry";
import { MAX_CHARS_LIMIT, MIN_CHARS_LIMIT } from "../session";
import { computeDrawStroke } from "./containment";
import {
  resolveSavePath,
  resolveTreeSavePath,
  writeImage,
  writeText,
} from "./save";
import { VISUAL_CONSTANTS } from "./visual";

/**
 * Tri-state screenshot mode (Round 10):
 *
 *   "off"        — no image, tree only (cheapest; the default)
 *   "annotated"  — tree + image with red ref badges painted over each rect
 *   "raw"        — tree + image with NO badges (clean pixels alongside the tree)
 *
 * Promoted from a boolean to a 3-state enum so the agent can get a clean
 * screenshot (no badges) from browser_snapshot itself — no separate tool. The
 * annotate hop fires only when `screenshot === "annotated"`; for `"raw"` the
 * captured bytes flow straight through to the image block.
 */
export type ScreenshotMode = "off" | "annotated" | "raw";

export interface CaptureOpts {
  detail: "standard" | "full";
  /** Longest outline to return, in characters. */
  maxChars: number;
  viewportOnly: boolean;
  screenshot: ScreenshotMode;
  // No `format` here — Round 7 removed the agent-facing param. Format is
  // derived from `save_to_path`'s file extension when a string; otherwise
  // defaults to JPEG (see save.ts::resolveSavePath).
  quality: number;
  maxWidth?: number;
  /** false → no save (default). true → auto-named in outputs_dir. String → explicit path. */
  save_to_path: boolean | string;
  /**
   * Offload the FULL UNCAPPED outline (no budget, no viewport filter; honours
   * `scope`) to a .txt/.md file. PER-CALL ONLY (invariant #39). The uncapped
   * tree's refs merge into `refRegistry` only — never `lastSnapshotRefs` — so
   * refs the agent reads from the file resolve via the standard
   * carried-forward path. Write failures are non-fatal (`treeSaveError`).
   */
  save_tree_to_path?: boolean | string;
  /** False for `browser_snapshot(screenshot:"raw", withTree:false)` paths — skip the tree walk entirely. */
  withTree: boolean;
  /**
   * CP5: when true (the auto-snapshot replay path), emit a diff against the
   * previous pruned tree of this tab instead of the full outline — provided a
   * comparable prior tree exists and the delta is actually smaller than the full
   * outline and fits the budget. Explicit `browser_snapshot` leaves this false
   * (default) and always returns the outline. Either way the new tree, whole,
   * becomes the next diff baseline.
   */
  allowDiff?: boolean;
  /**
   * Phase 4b opt-in: descend cross-origin OOPIFs and splice their subtrees into
   * the snapshot with `fN:`-namespaced refs. Replayed by the auto-snapshot path
   * (invariant #8) so an agent that opted in stays OOPIF-aware per action.
   */
  includeCrossOriginFrames?: boolean;
  /**
   * Scope the snapshot to the subtree rooted at this ref (a raw-tree nodeId,
   * including `fN:` refs when the same call descends cross-origin frames).
   * PER-CALL ONLY — never enters SnapshotParams, never replayed (invariant
   * #39). A scoped snapshot does NOT update the diff baseline
   * (`lastPrunedTree`): the baseline stays "last full-tree observation" so the
   * next action's auto-diff doesn't report every out-of-scope node as added.
   */
  scope?: string;
  /** Read on from this ref instead of the top. PER-CALL ONLY, like `scope`. */
  from?: string;
  /** Return only nodes containing this text. PER-CALL ONLY, like `scope`. */
  find?: string;
}

export interface CaptureResult {
  /** Goes into the text content block. */
  payload: Record<string, unknown>;
  /** Goes into the image content block. Omitted when no screenshot was requested. */
  image?: ImagePayload;
}

interface SnapshotCaptureResponse {
  tree?: RawNode;
  screenshot?: {
    format: "png" | "jpeg";
    dataBase64: string;
    resizedTo?: { width: number; height: number };
  };
  /** Set only when `withTree:true`; the annotation hop reads it. The
   * `withTree:false` standalone path doesn't need it — no rect scaling. */
  cssViewport?: { w: number; h: number };
}

/** First raw node (document order) matching the predicate. */
function findRaw(
  node: RawNode,
  pred: (n: RawNode) => boolean,
): RawNode | undefined {
  if (pred(node)) return node;
  for (const child of node.children) {
    const match = findRaw(child, pred);
    if (match) return match;
  }
  return undefined;
}

/**
 * Locate the page's active modal layer in the raw tree — the first node
 * helpers.js flagged `modal` (an open <dialog>/aria-modal/fullscreen holder is
 * effectively singular per page; nested duplicates restate the same layer).
 */
function findModalNode(node: RawNode): RawNode | undefined {
  return findRaw(node, (n) => Boolean(n.modal));
}

/**
 * The raw subtree a `scope` ref names. A line of text stands for the paragraph
 * it opens, which only its block holds in full.
 */
function findScope(tree: RawNode, ref: string): RawNode | undefined {
  const node = findRaw(tree, (n) => n.nodeId === ref);
  if (node?.block === undefined) return node;
  return findRaw(tree, (n) => n.nodeId === node.block) ?? node;
}

/** Page-chosen text in `meta` is bounded like the outline's. */
const FRAME_URL_CHARS = 200;
const FRAMES_LISTED = 50;

function summariseFrames(frames: FrameSummary[]): FrameSummary[] {
  return frames.slice(0, FRAMES_LISTED).map((f) => ({
    ...f,
    url:
      f.url.length > FRAME_URL_CHARS
        ? `${f.url.slice(0, FRAME_URL_CHARS)}…`
        : f.url,
  }));
}

/** Why the page is shown when an action's own changes do not fit, and where they are. */
function changesNote(diff: TreeDiff, opts: CaptureOpts): string {
  const same = [
    ...reachArgs(opts),
    opts.viewportOnly ? "viewportOnly:true" : "",
  ].filter(Boolean);
  const at = [
    diff.firstAdded ? `what it added starts at from:"${diff.firstAdded}"` : "",
    diff.firstChanged ? `what it changed at from:"${diff.firstChanged}"` : "",
    diff.firstRemoved ? `the first node it removed was ${diff.firstRemoved}` : "",
  ].filter(Boolean);
  return (
    `this action changed more than fits in maxChars (${diff.header}), so the page is shown ` +
    (diff.first ? `from the first change` : `from the top`) +
    `: ${at.join("; ")}` +
    (same.length ? `, with ${same.join(", ")}` : "") +
    (diff.first ? `. Call browser_snapshot for the top of the page` : "")
  );
}

/** Room for a page to grow a little between a NOTE and the call it asks for. */
const SCOPE_MARGIN_CHARS = 500;

/**
 * How to read a node whose own text the budget could not hold. The size is that
 * of the outline the advised call returns: a scope may show more than the node.
 */
function cutNote(tree: RawNode, ref: string, opts: CaptureOpts): string {
  const { meta: _meta, ...outline } = prune(findScope(tree, ref) ?? tree, {
    viewportOnly: false,
    detail: opts.detail,
  });
  const maxChars = Math.max(
    MIN_CHARS_LIMIT,
    serializeTree(outline as PrunedNode, Infinity).length + SCOPE_MARGIN_CHARS,
  );
  const call = [`scope:"${ref}"`, ...reachArgs(opts)];
  return (
    `ref ${ref} holds more text than fits here. ` +
    (maxChars <= MAX_CHARS_LIMIT
      ? `Read it whole with ${call.join(", ")}, maxChars:${maxChars}`
      : `It is longer than any snapshot can be: ${call.join(", ")}, save_tree_to_path:true writes it whole to a file`)
  );
}

/** The arguments without which another call may not have this one's refs. */
function reachArgs(opts: CaptureOpts): string[] {
  return [
    opts.detail === "full" ? `detail:"full"` : "",
    opts.includeCrossOriginFrames ? "includeCrossOriginFrames:true" : "",
  ].filter(Boolean);
}

interface AnnotateImageResponse {
  format: "png" | "jpeg";
  dataBase64: string;
  resizedTo?: { width: number; height: number };
}

export async function runUnifiedCapture(
  ctx: ToolContext,
  tabId: TabId,
  opts: CaptureOpts,
): Promise<CaptureResult> {
  // Round 7: format is no longer an agent-facing arg. Resolve it (and the
  // optional save path) up-front so the same value flows into both extension
  // hops (snapshot_capture chooses the encoder; annotate_image preserves it)
  // AND into the optional disk write at the end. A bad save_to_path string
  // throws here — short-circuit BEFORE any extension hop so the agent gets
  // a fast error instead of paying for an unused screenshot.
  let savePath: string | null = null;
  let format: "png" | "jpeg";
  let resolveError: string | undefined;
  try {
    const resolved = resolveSavePath(opts.save_to_path, tabId);
    savePath = resolved.path;
    format = resolved.format;
  } catch (err: any) {
    // Save errors must stay non-fatal — the image still returns inline. Stash
    // the message for the response and pick the default format for the
    // capture itself. (Pre-Round-7 traversal rejection had the same contract.)
    resolveError = err?.message ?? String(err);
    format = "jpeg";
  }

  // Round 10: `screenshot` is tri-state — capture pixels when the agent asked
  // for either annotated OR raw; skip the screenshot hop entirely on "off".
  const wantImage = opts.screenshot !== "off";

  // Hop 1: atomic snapshot + screenshot.
  const captureResp = (await ctx.daemon.exec(tabId, {
    kind: "snapshot_capture",
    withTree: opts.withTree,
    withScreenshot: wantImage,
    viewportOnly: opts.viewportOnly,
    format,
    quality: opts.quality,
    maxWidth: opts.maxWidth,
    includeCrossOriginFrames: opts.includeCrossOriginFrames,
  })) as SnapshotCaptureResponse;

  const payload: Record<string, unknown> = {};
  // Gate annotation on a tree that we just populated THIS call. Without the
  // flag, an extension hiccup that returned `screenshot` but no `tree` would
  // re-use stale refs from a prior snapshot and paint badges onto the wrong
  // bitmap — misleading rather than crashing.
  let justPopulated = false;

  if (opts.withTree && captureResp.tree) {
    // Scope: select the raw subtree BEFORE pruning, so budget/viewport/distill
    // all operate within the scoped region. Raw-tree nodeIds ARE the refs the
    // agent saw (including rebased fN: ids after cross-origin descent).
    let pruneRoot = captureResp.tree;
    for (const name of ["scope", "from"] as const) {
      // Cross-tab guard: page-side node ids are per-tab and both start at 1,
      // so a ref minted on another tab would usually COLLIDE with a real node
      // here and silently pick the wrong element — fail loud instead
      // (mirrors resolveRef's cross-tab error for action refs).
      if (opts[name] && ctx.session.lastSnapshotTabId !== tabId) {
        throw new Error(
          `${name} ref ${opts[name]} cannot be resolved on tab ${tabId} — the last snapshot was of ` +
            (ctx.session.lastSnapshotTabId !== undefined
              ? `tab ${ctx.session.lastSnapshotTabId}`
              : `no tab`) +
            `, and refs are per-tab. Call browser_snapshot on tab ${tabId} first, then use a ref from that snapshot.`,
        );
      }
    }
    if (opts.scope) {
      const scoped = findScope(captureResp.tree, opts.scope);
      if (!scoped) {
        throw new Error(
          `scope ref ${opts.scope} not found on tab ${tabId} — the element may have been removed, ` +
            `the ref may be from another tab or an older page state, or it may live inside a ` +
            `cross-origin frame (pass includeCrossOriginFrames:true on the SAME call and scope to its fN: ref). ` +
            `Retry without 'scope' to see the whole page.`,
        );
      }
      pruneRoot = scoped;
    }
    const prunedTree = prune(pruneRoot, {
      viewportOnly: opts.viewportOnly,
      detail: opts.detail,
    });
    populateRefs(ctx.session, prunedTree, captureResp.tree, tabId);
    // Remember the CSS viewport so trusted coordinate input (browser_click_xy /
    // browser_draw) can reject out-of-viewport coordinates with an actionable
    // error. Only set on a tree capture — that's the only hop that returns it.
    if (captureResp.cssViewport) ctx.session.lastViewport = captureResp.cssViewport;
    // The tree goes out as a compact indented outline (a string) and the
    // structured meta separately. The transport envelope stays JSON (action
    // results nest this under `payload.snapshot`).
    const { meta, ...rest } = prunedTree;
    const newTree = rest as PrunedNode;
    // CP5: on the auto-snapshot path (allowDiff), serialize a diff against the
    // previous pruned tree of THIS tab instead of the full outline — but never
    // when the diff would be larger than the full tree (a full-page navigation
    // turns over every ref, so the delta is all-removed + all-added). An
    // explicit browser_snapshot leaves allowDiff false → always full. `meta.mode`
    // records what was actually returned so the agent can tell at a glance.
    // A scoped snapshot never diffs (the prior baseline is a full tree — the
    // delta would be all out-of-scope refs "removed") and never REPLACES the
    // baseline (see CaptureOpts.scope). In practice scope is per-call-only and
    // allowDiff comes from the replay path, so the two never co-occur — the
    // guard is belt-and-braces.
    const prior =
      !opts.scope && opts.allowDiff && ctx.session.lastPrunedTreeTabId === tabId
        ? ctx.session.lastPrunedTree
        : undefined;
    const snapMeta: PruneMeta = { ...(meta ?? {}) };
    if (opts.scope) snapMeta.scope = opts.scope;
    // Surface the child-frame summary from the raw tree root (helpers.js logs
    // every frame the walk saw). Loud cross-origin boundaries (invariant #20):
    // a frame with `descended:false` was not traversed by the default snapshot.
    if (captureResp.tree.frames?.length) {
      snapMeta.frames = summariseFrames(captureResp.tree.frames);
    }
    // Modal awareness: surface the page's active modal layer (open <dialog>,
    // aria-modal overlay, fullscreen lock) from the raw tree — a modal usually
    // blocks interaction with everything else, so the agent must know it's
    // there even when the pruned outline buries it.
    const modalNode = findModalNode(captureResp.tree);
    if (modalNode) {
      snapMeta.modal = {
        type: modalNode.modal!,
        ...(modalNode.nodeId ? { ref: modalNode.nodeId } : {}),
        role: modalNode.role,
        ...(modalNode.name
          ? { name: modalNode.name.slice(0, LABEL_CHARS) }
          : {}),
      };
    }
    // Refs, the diff baseline and `total_candidates` all describe the whole
    // tree; only what is printed is held to the budget.
    const notes: string[] = [];
    let body: string | undefined;
    let printed: Printed;
    let from = opts.from;
    if (prior) {
      const diff = diffTrees(prior, newTree);
      const wholePage = serializeTree(newTree).length;
      if (diff.text.length <= opts.maxChars && diff.text.length < wholePage) {
        body = diff.text;
        printed = diff.printed;
        snapMeta.mode = "diff";
      } else if (wholePage > opts.maxChars) {
        // Neither fits, and the baseline moves on: this is the only result
        // that can say what the action did.
        notes.push(changesNote(diff, opts));
        from = diff.first;
      } else {
        notes.push(
          `this action changed so much of the page (${diff.header}) that it is shown whole instead`,
        );
      }
    }
    if (body === undefined) {
      snapMeta.mode = "full";
      // Scoping to a node is how its cut text is read, so nothing within the
      // scope is cut short of the budget itself.
      const fieldChars = opts.scope
        ? opts.maxChars
        : Math.min(FIELD_CHARS, opts.maxChars);
      const shown = windowTree(newTree, {
        maxChars: opts.maxChars,
        fieldChars,
        from,
        find: opts.find,
      });
      if (!shown)
        throw new Error(
          `from ref ${opts.from} is not in this snapshot — the page changed, or the ref lies outside the scope or viewport asked for. ` +
            `Repeat the detail, includeCrossOriginFrames, viewportOnly and scope of the snapshot the ref came from, or call browser_snapshot without 'from' to start again at the top.`,
        );
      body = serializeTree(shown.tree, fieldChars);
      printed = printedBy(shown.tree, fieldChars);
      if (shown.matches !== undefined) {
        snapMeta.matches = shown.matches;
        notes.push(
          `${shown.matches} ${shown.matches === 1 ? "node contains" : "nodes contain"} ${field(opts.find!, LABEL_CHARS)}` +
            (shown.resumed
              ? ` from ref ${from} on, after the rest of what surrounds the match just before it`
              : "") +
            (shown.matches || shown.resumed
              ? `, shown with neighbours. Read on from any ref with from:"<ref>"`
              : `. Try fewer words: text split by a link, drawn as an image or not yet loaded does not match`),
        );
      }
      if (shown.truncated) {
        snapMeta.truncated = shown.truncated;
        const next = shown.truncated.continue_from;
        const call = [
          `from:"${next}"`,
          opts.scope ? `scope:"${opts.scope}"` : "",
          ...reachArgs(opts),
          opts.viewportOnly ? "viewportOnly:true" : "",
          opts.find ? "the same find" : "",
        ].filter(Boolean);
        notes.push(
          `showing ${shown.truncated.shown} of ${shown.truncated.total} nodes. Continue with ${call.join(", ")}` +
            (opts.find ? "" : `; or find:"text" to jump to what you need`) +
            (opts.viewportOnly || opts.find
              ? ""
              : `, viewportOnly:true for what is on screen`) +
            `, scope:"<ref>" for one region`,
        );
      }
      if (shown.cut) notes.push(cutNote(captureResp.tree, shown.cut, opts));
      if (shown.skipped)
        notes.push(
          `${shown.skipped} enclosing ${shown.skipped === 1 ? "node is" : "nodes are"} left out above what is shown`,
        );
    }
    for (const [ref, stamp] of seenUserText(captureResp.tree, printed!))
      ctx.session.seenUserText.set(ref, stamp);
    if (notes.length) snapMeta.notice = notes.join(". ");
    // Lead the outline with every note that must not be missed: what this
    // snapshot leaves out plus any STANDING environment condition —
    // a pending native file chooser or a blocked debugger attach changes what
    // the agent should do next, so it belongs in front of the tree, not only
    // in the structured `environment` field.
    const leadNotes: string[] = [];
    const standing = ctx.daemon.peekEnv(tabId);
    if (standing?.fileChooser) {
      leadNotes.push(
        "a native file chooser was intercepted on this tab and awaits files — fulfil it with browser_upload (just `files`, no ref/selector) or the upload flow stays stalled",
      );
    }
    if (standing?.attachBlocked) {
      leadNotes.push(
        `debugger attach is blocked on this tab (${standing.attachBlocked.error}) — trusted input/screenshots unavailable until it clears; see environment.attachBlocked`,
      );
    }
    if (snapMeta.modal) {
      const m = snapMeta.modal;
      const label = m.name ? ` ${field(m.name)}` : "";
      const refPart = m.ref ? ` [ref=${m.ref}]` : "";
      leadNotes.push(
        `a modal layer is active (${m.type}: ${m.role}${label}${refPart}) — interaction outside it is likely blocked; deal with the modal first`,
      );
    }
    leadNotes.push(...notes);
    payload.tree = leadNotes.length
      ? `${leadNotes.map((n) => `NOTE: ${n}`).join("\n")}\n${body}`
      : body;
    payload.meta = snapMeta;
    // Refresh the baseline for the NEXT auto-snapshot diff (CP5) — except on a
    // scoped snapshot, whose subtree must not masquerade as a full-page prior.
    if (!opts.scope) {
      ctx.session.lastPrunedTree = newTree;
      ctx.session.lastPrunedTreeTabId = tabId;
    }
    justPopulated = true;

    // Tree offload: a second, UNCAPPED pipeline pass over the same raw tree
    // (no budget, no viewport filter, same scope/detail) written to disk. Its
    // refs merge into the cumulative registry so a ref the agent reads from
    // the file is actable; non-fatal like the image save.
    if (opts.save_tree_to_path) {
      try {
        const treePath = resolveTreeSavePath(opts.save_tree_to_path, tabId);
        const uncapped = prune(pruneRoot, {
          viewportOnly: false,
          detail: opts.detail,
        });
        const { meta: _uMeta, ...uncappedTree } = uncapped;
        writeText(treePath, serializeTree(uncappedTree as PrunedNode, Infinity));
        mergeRefsIntoRegistry(
          ctx.session,
          uncappedTree as PrunedNode,
          captureResp.tree,
          tabId,
        );
        payload.treeSavedTo = treePath;
      } catch (err: any) {
        payload.treeSaveError = err?.message ?? String(err);
      }
    }
  } else if (opts.save_tree_to_path) {
    // The caller asked for an offload but the capture returned no tree — keep
    // the "non-fatal but surfaced" contract (like saveError for images).
    payload.treeSaveError =
      "the capture returned no tree, so there was nothing to save — re-snapshot and retry";
  }

  let imageBase64 = captureResp.screenshot?.dataBase64;
  let imageFormat: "png" | "jpeg" =
    captureResp.screenshot?.format ?? format;
  let resizedTo = captureResp.screenshot?.resizedTo;

  // Hop 2 (conditional): annotate. Round 10: fires ONLY for `screenshot ===
  // "annotated"`. For `"raw"`, the captured bytes flow straight through —
  // clean pixels alongside the tree. Also skips when there are no refs to
  // badge (graceful no-op rather than an empty-rects round trip).
  if (
    opts.screenshot === "annotated" &&
    imageBase64 &&
    justPopulated &&
    ctx.session.lastSnapshotRefs.size > 0
  ) {
    const rawRects: Array<{
      ref: string;
      rect: { x: number; y: number; w: number; h: number };
    }> = [];
    // Refs cover the whole page; only those on screen are in the picture.
    const view = captureResp.cssViewport;
    for (const [ref, meta] of ctx.session.lastSnapshotRefs) {
      if (!meta.rect) continue;
      const { x, y, w, h } = meta.rect;
      if (view && (x >= view.w || y >= view.h || x + w <= 0 || y + h <= 0))
        continue;
      rawRects.push({ ref, rect: meta.rect });
    }
    if (rawRects.length > 0) {
      // Containment-based parent suppression. A rect that fully contains
      // another annotated rect gets `drawStroke:false` so the extension only
      // draws the badge, not the giant outer border. See containment.ts.
      const drawStrokeFlags = computeDrawStroke(rawRects);
      const rects = rawRects.map((r, i) => ({
        ...r,
        drawStroke: drawStrokeFlags[i]!,
      }));
      try {
        const annotated = (await ctx.daemon.exec(tabId, {
          kind: "annotate_image",
          imageBase64,
          format: imageFormat,
          quality: opts.quality,
          rects,
          // {w:0, h:0} defensive fallback — the extension's scale formula
          // short-circuits to identity when either dimension is 0, so the
          // capture itself doesn't crash if helpers ever return a synthetic
          // root (missing document.body). The fallback path logs a breadcrumb
          // extension-side so the failure is visible.
          cssViewport: captureResp.cssViewport ?? { w: 0, h: 0 },
          maxWidth: opts.maxWidth,
          constants: { ...VISUAL_CONSTANTS },
        })) as AnnotateImageResponse;
        imageBase64 = annotated.dataBase64;
        imageFormat = annotated.format;
        resizedTo = annotated.resizedTo ?? resizedTo;
      } catch (err: any) {
        // The tree must still be returned: the diff baseline has moved on to it
        // and its text counts as shown to the agent.
        payload.annotateError = `the picture has no ref badges: ${err?.message ?? String(err)}`;
      }
    }
  }

  if (wantImage && imageBase64) {
    payload.format = imageFormat;
    if (resizedTo) payload.resizedTo = resizedTo;
    // Save errors must never break the response — the image still returns
    // inline; the failure surfaces as a `saveError` field so the agent can
    // recover (try a different path, drop the save, etc.). Covers both
    // resolve-time errors (bad path, ".." segment, unknown extension when
    // somehow the schema didn't catch it) and write-time errors.
    if (resolveError) {
      payload.saveError = resolveError;
    } else if (savePath) {
      try {
        writeImage(savePath, imageBase64);
        payload.savedTo = savePath;
      } catch (err: any) {
        payload.saveError = err?.message ?? String(err);
      }
    }
    return {
      payload,
      image: {
        data: imageBase64,
        mimeType: imageFormat === "jpeg" ? "image/jpeg" : "image/png",
      },
    };
  }

  return { payload };
}
