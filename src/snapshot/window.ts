/**
 * The one place a snapshot is made smaller than the page: chooses which nodes
 * of a pruned tree fit a character budget, in document order.
 *
 * The budget counts outline characters because that is what a reader pays for;
 * a node count bounds nothing when one node can hold a whole file. The result
 * is a well-formed tree: every node shown is under its real ancestors. What
 * was left out is always reported, with the ref to continue from.
 */

import { countNodes, countRows, type PrunedNode, type PruneMeta } from "./prune";
import { TABLE_ROLES } from "./roles";
import { formatNodeFields } from "./serialize";

export interface WindowOptions {
  /** Outline characters to return. The first node is shown whatever its size. */
  maxChars: number;
  /** Longest single field, passed on to the serializer. */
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
}

interface Entry {
  node: PrunedNode;
  parent: number;
  cost: number;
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
  const entries: Entry[] = [];
  (function flatten(node: PrunedNode, parent: number, depth: number): void {
    const cost =
      depth * 2 +
      3 +
      formatNodeFields(node, opts.fieldChars).length +
      (TABLE_ROLES.has(node.role) ? ROWS_NOTE_CHARS : 0);
    const index = entries.push({ node, parent, cost }) - 1;
    for (const child of node.children ?? []) flatten(child, index, depth + 1);
  })(root, -1, 0);

  const start = opts.from
    ? entries.findIndex((e) => e.node.ref === opts.from)
    : 0;
  if (start < 0) return undefined;

  let wanted: number[] = [];
  let matches: number | undefined;
  if (opts.find) {
    const needle = normalise(opts.find);
    const hits: number[] = [];
    for (let i = start; i < entries.length; i++)
      if (textOf(entries[i]!.node).includes(needle)) hits.push(i);
    matches = hits.length;
    const near = new Set<number>();
    for (const hit of hits)
      for (let i = hit - FIND_NEIGHBOURS; i <= hit + FIND_NEIGHBOURS; i++)
        if (i >= start && i < entries.length) near.add(i);
    wanted = [...near].sort((a, b) => a - b);
  } else {
    for (let i = start; i < entries.length; i++) wanted.push(i);
  }

  const shown = new Set<number>();
  let used = 0;
  let stopped = -1;
  for (const index of wanted) {
    const path: number[] = [];
    for (let i = index; i >= 0 && !shown.has(i); i = entries[i]!.parent)
      path.push(i);
    const cost = path.reduce((sum, i) => sum + entries[i]!.cost, 0);
    if (shown.size && used + cost > opts.maxChars) {
      stopped = index;
      break;
    }
    used += cost;
    for (const i of path) shown.add(i);
  }
  shown.add(0); // no match, or the page title above a `find` result

  if (shown.size === entries.length) return { tree: root, matches };
  const total = countNodes(root);
  const tree = rebuild(entries, shown);
  return {
    tree,
    matches,
    ...(stopped >= 0
      ? {
          truncated: {
            shown: countNodes(tree),
            total,
            continue_from: entries[stopped]!.node.ref,
          },
        }
      : {}),
  };
}

/** Copy the chosen nodes into a tree; a table that lost rows says so. */
function rebuild(entries: Entry[], shown: Set<number>): PrunedNode {
  const copies = new Map<number, PrunedNode>();
  for (const i of [...shown].sort((a, b) => a - b)) {
    const { node, parent } = entries[i]!;
    const copy: PrunedNode = { ...node };
    delete copy.children;
    copies.set(i, copy);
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
