/**
 * The one place a snapshot is made smaller than the page: chooses which nodes
 * of a pruned tree fit a character budget, in document order.
 *
 * The budget counts outline characters because that is what a reader pays for;
 * a node count bounds nothing when one node can hold a whole file. The outline
 * never exceeds it. The result is a well-formed tree: every node shown is
 * under its real ancestors. What was left out is always reported, with the ref
 * to continue from.
 */

import { countNodes, countRows, type PrunedNode, type PruneMeta } from "./prune";
import { TABLE_ROLES } from "./roles";
import {
  FIELD_CHARS,
  formatNodeFields,
  LABEL_CHARS,
  serializeTree,
} from "./serialize";

export interface WindowOptions {
  /** Longest outline to return, in characters. */
  maxChars: number;
  /** Longest single field; the serializer must be given the same. */
  fieldChars?: number;
  /** Start at this ref instead of the top; its ancestors are shown for context. */
  from?: string;
  /** Show only nodes whose text contains this, with their neighbours. */
  find?: string;
}

export interface Windowed {
  tree: PrunedNode;
  truncated?: PruneMeta["truncated"];
  /** Set with `find`: how many nodes match, from `from` onward. */
  matches?: number;
  /** The first nodes shown are neighbours of a match before `from`. */
  resumed?: boolean;
  /** The ref whose own text had to be cut to fit the budget. */
  cut?: string;
  /** Ancestors left out because the budget could not hold them all. */
  skipped?: number;
}

interface Entry {
  node: PrunedNode;
  parent: number;
}

/** Nodes shown on each side of a `find` match: a label usually sits beside its value. */
const FIND_NEIGHBOURS = 2;

/** Room for the ` (showing X of Y rows)` note a cut table gains afterwards. */
const ROWS_NOTE_CHARS = 40;

/** Returns undefined when `from` names no node of this tree. */
export function windowTree(
  root: PrunedNode,
  opts: WindowOptions,
): Windowed | undefined {
  const fieldChars = opts.fieldChars ?? FIELD_CHARS;
  if (
    !opts.from &&
    !opts.find &&
    serializeTree(root, fieldChars).length <= opts.maxChars
  )
    return { tree: root };

  const entries: Entry[] = [];
  (function flatten(node: PrunedNode, parent: number): void {
    const index = entries.push({ node, parent }) - 1;
    for (const child of node.children ?? []) flatten(child, index);
  })(root, -1);

  const start = opts.from
    ? entries.findIndex((e) => e.node.ref === opts.from)
    : 0;
  if (start < 0) return undefined;

  let wanted: number[] = [];
  let matches: number | undefined;
  let resumed = false;
  if (opts.find) {
    const needle = normalise(opts.find);
    const hits: number[] = [];
    // A match just before `from` still has neighbours after it: a part can end
    // between a label and its value.
    for (let i = Math.max(0, start - FIND_NEIGHBOURS); i < entries.length; i++)
      if (textOf(entries[i]!.node).includes(needle)) hits.push(i);
    matches = hits.filter((i) => i >= start).length;
    resumed = matches < hits.length;
    const near = new Set<number>();
    for (const hit of hits)
      for (let i = hit - FIND_NEIGHBOURS; i <= hit + FIND_NEIGHBOURS; i++)
        if (i >= start && i < entries.length) near.add(i);
    wanted = [...near].sort((a, b) => a - b);
  } else {
    for (let i = start; i < entries.length; i++) wanted.push(i);
  }

  /** Characters of a node's line, with its newline. */
  const cost = (index: number, depth: number, max: number): number => {
    const { node } = entries[index]!;
    return (
      depth * 2 +
      3 +
      formatNodeFields(node, max).length +
      (TABLE_ROLES.has(node.role) ? ROWS_NOTE_CHARS : 0)
    );
  };

  const shown = new Map<number, number>(); // entry → depth it is printed at
  const limits = new Map<number, number>(); // entry → its own field limit
  const skipped = new Set<number>();
  let cut: Windowed["cut"];
  let used = 0;
  let stopped = -1;

  /**
   * Show one node whatever its size, so that reading on always gets further:
   * first shorten its ancestors, then leave out those furthest from it (the
   * page itself stays), then cut its own text to the room that is left.
   */
  function squeeze(index: number, ancestors: number[]): void {
    const contextRoom = Math.floor(opts.maxChars / 2);
    const label = Math.min(LABEL_CHARS, fieldChars);
    const page = ancestors[ancestors.length - 1];
    const kept: number[] = [];
    let context = page === undefined ? 0 : cost(page, 0, label);
    for (const i of ancestors.slice(0, -1)) {
      // Everything below it moves one level in.
      const more = cost(i, 1, label) + 2 * (kept.length + 1);
      if (context + more > contextRoom) break;
      context += more;
      kept.push(i);
    }
    for (const i of ancestors.slice(kept.length, -1)) skipped.add(i);
    const path = [...(page === undefined ? [] : [page]), ...kept.reverse()];
    path.forEach((i, depth) => {
      shown.set(i, depth);
      limits.set(i, label);
    });

    const depth = path.length;
    const room = opts.maxChars - (context - 2 * kept.length);
    let max = fieldChars;
    if (cost(index, depth, max) > room) {
      let low = 1;
      while (low < max) {
        const mid = Math.ceil((low + max) / 2);
        if (cost(index, depth, mid) <= room) low = mid;
        else max = mid - 1;
      }
      limits.set(index, max);
      cut = entries[index]!.node.ref;
    }
    shown.set(index, depth);
    used = opts.maxChars - room + cost(index, depth, max);
  }

  for (const index of wanted) {
    const path: number[] = [];
    let above = index;
    for (; above >= 0 && !shown.has(above); above = entries[above]!.parent)
      if (!skipped.has(above)) path.push(above);
    const base = above < 0 ? 0 : shown.get(above)! + 1;
    const total = path.reduce(
      (sum, i, k) => sum + cost(i, base + path.length - 1 - k, fieldChars),
      0,
    );
    if (used + total <= opts.maxChars) {
      used += total;
      path.forEach((i, k) => shown.set(i, base + path.length - 1 - k));
    } else if (shown.size) {
      stopped = index;
      break;
    } else squeeze(index, path.slice(1));
  }
  if (!shown.has(0)) {
    // No match: the page line alone.
    shown.set(0, 0);
    limits.set(0, Math.min(LABEL_CHARS, fieldChars));
  }

  if (shown.size === entries.length && !limits.size)
    return { tree: root, matches, ...(resumed ? { resumed } : {}) };
  const tree = rebuild(entries, shown, limits);
  return {
    tree,
    matches,
    ...(resumed ? { resumed } : {}),
    ...(cut ? { cut } : {}),
    ...(skipped.size ? { skipped: skipped.size } : {}),
    ...(stopped >= 0
      ? {
          truncated: {
            shown: countNodes(tree),
            total: countNodes(root),
            continue_from: entries[stopped]!.node.ref,
          },
        }
      : {}),
  };
}

/** Copy the chosen nodes into a tree; a table that lost rows says so. */
function rebuild(
  entries: Entry[],
  shown: Map<number, number>,
  limits: Map<number, number>,
): PrunedNode {
  const copies = new Map<number, PrunedNode>();
  for (const i of [...shown.keys()].sort((a, b) => a - b)) {
    const { node } = entries[i]!;
    const copy: PrunedNode = { ...node };
    delete copy.children;
    const limit = limits.get(i);
    if (limit !== undefined) copy.fieldChars = limit;
    copies.set(i, copy);
    let parent = entries[i]!.parent;
    while (parent >= 0 && !copies.has(parent)) parent = entries[parent]!.parent;
    if (parent >= 0) (copies.get(parent)!.children ??= []).push(copy);
  }
  for (const [i, copy] of copies) {
    if (!TABLE_ROLES.has(copy.role)) continue;
    const source = entries[i]!.node;
    const total = source.rowsShown?.total ?? countRows(source);
    const rows = countRows(copy);
    if (rows < total) copy.rowsShown = { shown: rows, total };
  }
  return copies.get(0)!;
}

const normalise = (s: string): string =>
  s.replace(/\s+/g, " ").trim().toLowerCase();

function textOf(node: PrunedNode): string {
  return normalise(
    [node.name, node.value, ...(node.values ?? [])].filter(Boolean).join(" "),
  );
}
