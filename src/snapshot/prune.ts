/**
 * Accessibility tree pruner — deterministic, document-order, facts-only.
 *
 * Input: a raw a11y tree as produced by the extension's in-DOM walker.
 * Output: a filtered + losslessly-distilled tree in document order,
 * with refs that map 1:1 to the page-side nodeIds.
 *
 * Pipeline (fully deterministic — no scoring, no salience ranking anywhere):
 *   1. collect — DFS preorder walk applying the facts-only keep-rules
 *      (interactive ∪ nav ∪ data roles ∪ any named node; `detail:"full"` keeps
 *      everything), cookie-banner collapse, aria-hidden/inert skip.
 *   2. build   — reconstruct the kept nodes into a tree (nearest kept ancestor).
 *   3. distill — lossless structural compression (see distill.ts): merges and
 *      unwraps redundancy without ever removing a fact-bearing node.
 *
 * The result is the whole page (or its viewport, when asked). Choosing how much
 * of it to show is window.ts's job alone.
 */

import { distill } from "./distill";
import {
  CELL_ROLES,
  DATA_ROLES,
  INTERACTIVE_ROLES,
  NAV_ROLES,
  TABLE_ROLES,
} from "./roles";

/** A child frame the walk met, and whether its content is in the tree. */
export interface FrameSummary {
  url: string;
  descended: boolean;
}

export interface RawNode {
  nodeId?: string;
  role: string;
  name?: string;
  description?: string;
  value?: string;
  checked?: boolean | "mixed";
  selected?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  level?: number;
  rect?: { x: number; y: number; w: number; h: number };
  inViewport?: boolean;
  depth: number;
  // Extra flags surfaced by helpers.js (extension-side a11y walker). Used by
  // the pruner's deterministic filters — cookie-banner collapse, a11y-hidden
  // filtering, position-fixed overlay detection.
  ariaHidden?: boolean;
  inert?: boolean;
  /**
   * Modal-layer marker from helpers.js (HELPERS_VERSION 13): "dialog" for an
   * open `<dialog>`, "ariaModal" for aria-modal="true", "fullscreen" for the
   * Fullscreen-API lock holder. Not consumed by the pruner — carried on the
   * raw tree so capture.ts can surface a standing modal in snapMeta.modal +
   * a leading NOTE (environment awareness).
   */
  modal?: "dialog" | "ariaModal" | "fullscreen";
  position?: string;
  /**
   * On a text node: the id of the block box it flows in. Text nodes that are
   * neighbours in one block are one run of prose, and carry their own edge
   * whitespace so they join exactly.
   */
  block?: string;
  /**
   * Set by helpers.js when this interactive element is NOT the topmost
   * hit-tested element at its own centre — a ghost/under-layer node (e.g. a
   * stale carousel slide kept mounted under the active one). Passed through to
   * the pruned tree and serialized as a loud `[occluded]` flag — the agent
   * sees the fact instead of the node silently ranking lower.
   */
  occluded?: boolean;
  /**
   * Set by helpers.js on a child-frame node whose document could not be
   * traversed (cross-origin SecurityError, too-deep nesting, or unloaded). The
   * subtree is a single leaf; `frameUrl` carries the frame's src. The
   * serializer renders a recovery hint so the boundary is loud.
   */
  crossOrigin?: boolean;
  frameUrl?: string;
  /**
   * Phase 4b: set on a cross-origin frame leaf AFTER its subtree was descended
   * and spliced in (executeScript into the OOPIF's realm). The `crossOrigin`
   * flag is cleared on success so only `frameDescended` remains — the serializer
   * renders "descended" instead of the "not descended" recovery hint.
   */
  frameDescended?: boolean;
  /**
   * Per-walk frame summary, set ONLY on the tree root by helpers.js — every
   * child frame the walk encountered and whether it was descended (same-origin)
   * or skipped (cross-origin / too-deep / unloaded). The pruner passes this
   * through: `runUnifiedCapture` reads `tree.frames` and surfaces it as
   * `meta.frames` so skipped frames are loud (invariant #20).
   */
  frames?: FrameSummary[];
  /**
   * Page CSS-pixel viewport (`window.innerWidth` × `innerHeight`) at snapshot
   * time. Set on the tree root only by `helpers.js::__mcpA11y`. The pruner
   * does not consume this — it's a passthrough: the extension's
   * `doSnapshotCapture` reads `tree.cssViewport` and re-surfaces it at the
   * `snapshot_capture` response's top level, where `runUnifiedCapture` picks
   * it up and forwards it to the `annotate_image` hop. Declared here so the
   * helpers.js assignment has a typed shape to mirror.
   */
  cssViewport?: { w: number; h: number };
  /**
   * On a field holding text that may be the user's, on a page they share with
   * the agent: the text a result must print for the agent to have seen it all
   * (null when some of it is in no walk), and an opaque stamp for it. The page
   * lets the agent replace the text only against its stamp (seen.ts).
   */
  userText?: { stamp: string; text: string | null };
  children: RawNode[];
}

export interface PrunedNode {
  ref: string;
  role: string;
  name?: string;
  value?: string;
  checked?: boolean | "mixed";
  selected?: boolean;
  disabled?: boolean;
  level?: number;
  /** Interactive element hidden under another layer at its own centre (see
   * RawNode.occluded). Serialized as `[occluded]`. */
  occluded?: boolean;
  values?: string[];
  /**
   * Set on a table/grid/treegrid node when some of its rows are not shown
   * (`viewportOnly`, or the character budget) — the serializer appends
   * `(showing X of Y rows)` so a partial table is loud. Rendering annotation
   * only: deliberately NOT diff-tracked (row added/removed lines already
   * convey row churn).
   */
  rowsShown?: { shown: number; total: number };
  /** Cross-origin child-frame leaf — see RawNode.crossOrigin. The serializer
   * renders a recovery hint next to it. */
  crossOrigin?: boolean;
  /** Cross-origin frame whose subtree WAS descended (Phase 4b). */
  frameDescended?: boolean;
  frameUrl?: string;
  /** See RawNode.block. Keeps separate paragraphs apart; never rendered. */
  block?: string;
  /**
   * Longest single field to print of this node, where it differs from the
   * outline's. Rendering annotation from window.ts; NOT diff-tracked.
   */
  fieldChars?: number;
  children?: PrunedNode[];
}

export interface PruneOptions {
  viewportOnly?: boolean;
  detail?: "standard" | "full";
}

export interface PruneMeta {
  /** Nodes on the whole page after pruning, whatever part of it is shown. */
  total_candidates?: number;
  /**
   * Set when the character budget ended the outline early. `total` counts the
   * tree that was cut, `continue_from` is the first node that did not fit.
   */
  truncated?: { shown: number; total: number; continue_from: string };
  /** Set with `find`: how many nodes match. */
  matches?: number;
  /** What this snapshot leaves out and how to get it, as said in its NOTE. */
  notice?: string;
  /**
   * The ref this snapshot was scoped to, when the caller passed `scope`. Set
   * by `runUnifiedCapture` (not `prune` — scoping selects the raw subtree
   * before the pruner runs). Everything in the tree — and `total_candidates` —
   * is relative to this subtree.
   */
  scope?: string;
  /**
   * Snapshot mode — "full" (the whole pruned tree) or "diff" (only what changed
   * since the previous snapshot of this tab). Set by runUnifiedCapture (the diff
   * layer in CP5), NOT by prune() — prune always produces a full tree; the
   * capture orchestrator decides whether to serialize it whole or as a delta.
   * Explicit browser_snapshot is always "full"; an action's auto-snapshot is
   * "diff" when a comparable prior tree exists and the delta is smaller than the
   * full outline, else "full".
   */
  mode?: "diff" | "full";
  /**
   * Child-frame summary surfaced from the raw tree root (helpers.js sets it
   * during the walk). Lists every child frame and whether the snapshot
   * descended it. Set by `runUnifiedCapture` (not `prune` — it lives on the raw
   * root, which the pruner doesn't carry through), and only when ≥1 child frame
   * exists. Makes a skipped cross-origin frame loud (invariant #20).
   */
  frames?: FrameSummary[];
  /**
   * The page's active modal layer, when one exists — the first raw-tree node
   * flagged `modal` by helpers.js (open `<dialog>`, aria-modal="true", or the
   * Fullscreen-API lock holder). Set by `runUnifiedCapture` (not `prune` — the
   * flag rides the raw tree). A modal usually means interaction outside it is
   * blocked or ignored, so it also leads the outline as a NOTE.
   */
  modal?: { type: "dialog" | "ariaModal" | "fullscreen"; ref?: string; role: string; name?: string };
}

const COOKIE_BANNER_NAME_RE =
  /(cookie|consent|gdpr|privacy preference|privacy setting)/i;
const COOKIE_BANNER_ROLES = new Set([
  "dialog",
  "alertdialog",
  "region",
  "banner",
]);

interface Candidate {
  node: RawNode;
  parentIdx: number;
}

export function prune(
  root: RawNode,
  opts: PruneOptions = {},
): PrunedNode & { meta?: PruneMeta } {
  const detail = opts.detail ?? "standard";
  // Always built, so `total_candidates` and a table's row total describe the
  // whole page even when only its viewport is returned.
  const full = buildDistilled(root, detail, false);
  let tree = full;
  if (opts.viewportOnly) {
    tree = buildDistilled(root, detail, true);
    annotateRowsShown(tree, full);
  }
  return { ...tree, meta: { total_candidates: countNodes(full) } };
}

/**
 * Compare each table/grid node in the viewport tree against its counterpart in
 * the full tree by ref; where the viewport left rows out, stamp
 * `rowsShown {shown, total}`. Row counts span the whole subtree (rowgroups
 * nest between a table and its rows in full mode). No-op when the final tree
 * IS the full tree (shown always equals total).
 */
function annotateRowsShown(finalTree: PrunedNode, fullTree: PrunedNode): void {
  const totals = new Map<string, number>();
  (function collectTotals(n: PrunedNode): void {
    if (TABLE_ROLES.has(n.role)) totals.set(n.ref, countRows(n));
    if (n.children) for (const c of n.children) collectTotals(c);
  })(fullTree);
  (function stamp(n: PrunedNode): void {
    if (TABLE_ROLES.has(n.role)) {
      const total = totals.get(n.ref);
      if (total !== undefined) {
        const shown = countRows(n);
        if (shown < total) n.rowsShown = { shown, total };
      }
    }
    if (n.children) for (const c of n.children) stamp(c);
  })(finalTree);
}

/**
 * A collapsed node's textContent-fallback name is just its children's text
 * mashed together — printing it next to `values:` doubles the line. Drop the
 * name ONLY when it IS that mash: whitespace-stripped, the name must equal the
 * concatenation of the values. An AUTHORED label (an aria-label saying
 * something the cells don't) fails the equality and is kept. A per-value
 * `includes` containment test is NOT enough — short cell values ("1","0","2")
 * are substrings of almost any label ("2010 Olympics…"), silently deleting
 * authored names on ordinary numeric data grids.
 */
function dropNameRestatedByValues(node: PrunedNode): void {
  if (!node.name || !node.values?.length) return;
  const strip = (s: string) => s.replace(/\s+/g, "");
  if (strip(node.name) === strip(node.values.join(""))) delete node.name;
}

/**
 * Rows in THIS table only — recursion descends through rowgroups but stops at
 * nested tables, which carry their own independent `rowsShown` annotation.
 * Counting through them would report an outer count that is numerically false.
 */
export function countRows(n: PrunedNode): number {
  let count = n.role === "row" ? 1 : 0;
  if (n.children)
    for (const c of n.children)
      if (!TABLE_ROLES.has(c.role)) count += countRows(c);
  return count;
}

/**
 * One deterministic pipeline pass: collect (keep-rules, DFS preorder) → build
 * (nearest-kept-ancestor tree) → distill (lossless compression). A viewport
 * tree is a second full pass: determinism over threading a filter through
 * incremental state.
 */
function buildDistilled(
  root: RawNode,
  detail: "standard" | "full",
  viewportFilter: boolean,
): PrunedNode {
  // Pass 1: DFS preorder collect. Candidate order IS document order — the
  // array index doubles as the document-order rank, and a kept node's children
  // attach to it (or to its nearest kept ancestor when it was filtered).
  const candidates: Candidate[] = [];
  collect(root, -1, detail, candidates);

  // Viewport gate at pick time (not collect time) so parentIdx references stay
  // stable for the tree-build step. `nearestSelectedAncestor` naturally skips
  // filtered candidates. The document root (candidate 0) always survives the
  // gate: its page-side rect sits at the document top, so once the page is
  // scrolled it reads as out-of-viewport and the tree would degrade into a
  // rootless forest — losing the page title and churning diffs with a phantom
  // "- WebArea" removal on every scroll.
  const selected: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (!viewportFilter || i === 0 || candidates[i]!.node.inViewport !== false)
      selected.push(i);
  }

  // Refs map 1:1 to the page-side nodeId so the in-page `findByRef` can resolve
  // them to the exact element the agent saw in this snapshot. Synthetic root
  // (no nodeId) keeps "0".
  const selectedSet = new Set(selected);
  const idxToRef = new Map<number, string>();
  for (const idx of selected)
    idxToRef.set(idx, candidates[idx]!.node.nodeId ?? String(idx + 1));

  function nearestSelectedAncestor(idx: number): number | -1 {
    let walk = candidates[idx]!.parentIdx;
    while (walk >= 0) {
      if (selectedSet.has(walk)) return walk;
      walk = candidates[walk]!.parentIdx;
    }
    return -1;
  }

  const childrenOf = new Map<number, number[]>();
  for (const idx of selected) {
    const parent = nearestSelectedAncestor(idx);
    if (!childrenOf.has(parent)) childrenOf.set(parent, []);
    childrenOf.get(parent)!.push(idx);
  }

  /**
   * A "simple" cell can be represented by its name alone: a cell-role node
   * whose kept descendants are all plain text — no interactive control, no
   * nested structure the agent might need a ref for.
   */
  function isSimpleCell(idx: number): boolean {
    if (!CELL_ROLES.has(candidates[idx]!.node.role)) return false;
    const stack = [...(childrenOf.get(idx) ?? [])];
    while (stack.length) {
      const i = stack.pop()!;
      const role = candidates[i]!.node.role;
      if (role !== "text" && role !== "StaticText") return false;
      stack.push(...(childrenOf.get(i) ?? []));
    }
    return true;
  }

  /** Everything a simple cell says: its name, then text its name leaves out. */
  function cellText(idx: number): string {
    const inner = (childrenOf.get(idx) ?? []).map(cellText);
    return [candidates[idx]!.node.name?.trim() ?? "", ...inner]
      .filter(Boolean)
      .join(" ");
  }

  function build(idx: number, isRoot: boolean): PrunedNode {
    const c = candidates[idx]!;
    const node: PrunedNode = {
      ref: idxToRef.get(idx)!,
      role: c.node.role,
    };
    if (c.node.name?.trim()) node.name = c.node.name.trim();
    if (c.node.block) node.block = c.node.block;
    if (c.node.value) node.value = c.node.value;
    if (c.node.checked !== undefined) node.checked = c.node.checked;
    if (c.node.selected !== undefined) node.selected = c.node.selected;
    if (c.node.disabled) node.disabled = true;
    if (c.node.level !== undefined) node.level = c.node.level;
    if (c.node.occluded) node.occluded = true;
    if (c.node.crossOrigin) {
      node.crossOrigin = true;
      if (c.node.frameUrl) node.frameUrl = c.node.frameUrl;
    }
    if (c.node.frameDescended) {
      node.frameDescended = true;
      if (c.node.frameUrl) node.frameUrl = c.node.frameUrl;
    }

    const children = childrenOf.get(idx) ?? [];
    if (children.length === 0) return node;

    // Row collapse (table-aware): a row whose kept children are ALL simple
    // cells collapses to `values:` — one entry per cell in document order,
    // empty-name cells contributing "" so columns stay positionally aligned
    // across rows (header rows collapse too, giving column association by
    // position). A row with any interactive/structured cell — e.g. a header
    // cell holding a sort button, or a data cell holding a link — stays
    // expanded so those controls keep targetable refs. The pruned ROOT never
    // collapses: `scope:"<rowRef>"` must always recover the cell refs.
    if (!isRoot && c.node.role === "row" && children.every(isSimpleCell)) {
      node.values = children.map(cellText);
      dropNameRestatedByValues(node);
      return node;
    }

    // Data-collapse: data-role parent with ≥2 text-only children → values:[...]
    if (DATA_ROLES.has(c.node.role)) {
      const childNodes = children.map((i) => candidates[i]!.node);
      const textKids = childNodes.filter(
        (n) => n.role === "text" || n.role === "StaticText",
      );
      const nonTextKids = childNodes.filter(
        (n) => n.role !== "text" && n.role !== "StaticText",
      );
      if (textKids.length >= 2 && nonTextKids.length === 0) {
        const values = textKids
          .map((n) => n.name?.trim())
          .filter((s): s is string => Boolean(s));
        if (values.length) {
          node.values = values;
          dropNameRestatedByValues(node);
        }
        return node;
      }
    }
    node.children = children.map((i) => build(i, false));
    return node;
  }

  // Synthesize root if root itself wasn't kept
  const roots = childrenOf.get(-1) ?? [];
  let tree: PrunedNode;
  if (roots.length === 1) {
    tree = build(roots[0]!, true);
  } else {
    tree = {
      ref: "0",
      role: root.role ?? "WebArea",
      children: roots.map((i) => build(i, false)),
    };
  }

  // Pass 3: lossless distillation — merges/unwraps redundant structure. Never
  // removes a fact-bearing node (see distill.ts's hard safety rule).
  return distill(tree);
}

/**
 * DFS preorder candidate collection. Applies (in order): aria-hidden/inert
 * skip, cookie-banner collapse (subtree → one targetable placeholder
 * candidate, in document order), and the facts-only keep-rules — standard mode
 * keeps everything interactive/navigational/data-bearing plus ANY named node;
 * `detail:"full"` keeps every node. Filtered nodes pass their parentIdx down so
 * their kept descendants re-parent to the nearest kept ancestor.
 */
function collect(
  node: RawNode,
  parentIdx: number,
  detail: "standard" | "full",
  candidates: Candidate[],
): void {
  // a11y-hidden / inert subtrees: the user can't interact with them, so the
  // agent shouldn't waste tokens enumerating them.
  if (node.ariaHidden || node.inert) return;

  // Cookie banner collapse: detect the wrapper by name + role + fixed
  // position. Replace the entire subtree with a single placeholder so the
  // agent can dismiss it intentionally without flooding their context with
  // its 30-checkbox guts.
  if (
    COOKIE_BANNER_ROLES.has(node.role) &&
    (node.position === "fixed" || node.position === "sticky") &&
    node.name &&
    COOKIE_BANNER_NAME_RE.test(node.name)
  ) {
    candidates.push({
      node: {
        nodeId: node.nodeId,
        role: "banner",
        name: `${node.name} (collapsed; cookie consent overlay)`,
        depth: node.depth,
        rect: node.rect,
        inViewport: node.inViewport,
        children: [],
      },
      parentIdx,
    });
    return;
  }

  // Facts-only keep-rules. Standard mode includes the whole SEMANTIC tree:
  // anything interactive/navigational/data-bearing, plus ANY named node —
  // including named landmarks/containers (region/main/navigation/list/group
  // with an aria-label). Table structure (table/grid + cell roles) is kept
  // even unnamed: the table node anchors the `(showing X of Y rows)`
  // annotation and is the natural scope target, and an EMPTY cell must occupy
  // its column slot or the row-collapse `values:` lists would misalign across
  // rows. Other unnamed structural nodes (generic divs, unlabeled wrappers)
  // stay out of standard mode — they add depth without signal; `detail:"full"`
  // is the escape hatch for the truly-complete tree.
  const keep =
    detail === "full" ||
    INTERACTIVE_ROLES.has(node.role) ||
    NAV_ROLES.has(node.role) ||
    DATA_ROLES.has(node.role) ||
    CELL_ROLES.has(node.role) ||
    TABLE_ROLES.has(node.role) ||
    Boolean(node.name && node.name.trim());

  let idx = parentIdx;
  if (keep) {
    // Prose split by inline markup (`a <b>b</b> c`) arrives as neighbouring
    // text nodes of one block: rejoin it under the first fragment's ref.
    const prev = candidates[candidates.length - 1];
    if (
      node.block !== undefined &&
      prev?.node.block === node.block &&
      prev.parentIdx === parentIdx
    ) {
      prev.node = { ...prev.node, name: `${prev.node.name}${node.name}` };
      return;
    }
    idx = candidates.length;
    candidates.push({ node, parentIdx });
  }
  for (const child of node.children) collect(child, idx, detail, candidates);
}

/** Count candidate-derived nodes (the synthetic "0" sentinel is not counted). */
export function countNodes(tree: PrunedNode): number {
  let n = tree.ref === "0" ? 0 : 1;
  if (tree.children) for (const c of tree.children) n += countNodes(c);
  return n;
}
