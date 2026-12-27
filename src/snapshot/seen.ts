/**
 * Which of the user's own text a result has really shown the agent.
 *
 * On a page both share, the agent may replace text the user may have typed only
 * after seeing it. The page cannot tell: a search, a later part, a clipped
 * field or a change report may leave out what the walk read. So each field
 * holding such text arrives stamped (RawNode.userText), and its stamp is given
 * back only when the outline printed all of its text. A doubt counts as unseen.
 */

import type { PrunedNode, RawNode } from "./prune";
import { FIELD_CHARS, wholeFields } from "./serialize";

/** Ref → the texts of that node an outline printed in full. */
export type Printed = Map<string, string[]>;

/** What serializeTree(tree, max) prints in full. */
export function printedBy(tree: PrunedNode, max = FIELD_CHARS): Printed {
  const out: Printed = new Map();
  (function visit(node: PrunedNode): void {
    out.set(node.ref, wholeFields(node, node.fieldChars ?? max));
    for (const child of node.children ?? []) visit(child);
  })(tree);
  return out;
}

/** The fields whose user text `printed` holds whole: ref → stamp. */
export function seenUserText(raw: RawNode, printed: Printed): Map<string, string> {
  const seen = new Map<string, string>();
  (function visit(node: RawNode): void {
    const { stamp, text } = node.userText ?? {};
    if (stamp && node.nodeId && text != null && showsAll(node, squash(text), printed))
      seen.set(node.nodeId, stamp);
    for (const child of node.children) visit(child);
  })(raw);
  return seen;
}

/**
 * Do the printed texts at and below a field, in page order, make up `text`? A
 * text may be passed over, because labels are printed among the content.
 */
function showsAll(field: RawNode, text: string, printed: Printed): boolean {
  if (!text) return printed.has(field.nodeId!);
  let reached = new Set([0]);
  (function visit(node: RawNode): void {
    for (const piece of printed.get(node.nodeId ?? "") ?? []) {
      // A field with content of its own below it is named by a label.
      if (node === field && node.children.length && piece === node.name?.trim())
        continue;
      const part = squash(piece);
      if (!part) continue;
      const next = new Set(reached);
      for (const at of reached)
        if (text.startsWith(part, at)) next.add(at + part.length);
      reached = next;
    }
    for (const child of node.children) visit(child);
  })(field);
  return reached.has(text.length);
}

// As helpers.js compares text, zero-width characters aside.
const squash = (s: string): string =>
  s.replace(/[\s\u200b-\u200d\u2060]+/g, "").toLowerCase();
