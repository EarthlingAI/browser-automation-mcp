// Page text in the a11y walk (helpers.js). helpers.js is an injected IIFE, run
// here in a bare VM context over stub nodes. Pins that text is reported once,
// where it stands, and that a password never leaves the page.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HELPERS = fs.readFileSync(
  fileURLToPath(new URL("../../browser-extension/inject/helpers.js", import.meta.url)),
  "utf8",
);

const INLINE = new Set(["A", "B", "SPAN", "BUTTON"]);

/** el("P", "text", el("B", "more")) → a stub element holding real text nodes. */
const el = (tag, ...content) => {
  const props = content[0]?.props && !content[0].tag ? content.shift().props : {};
  return { tag, props, content };
};

function walk(bodySpec) {
  class Element {}
  const view = { getComputedStyle: (e) => e.style };
  const adopt = (spec, parent) => {
    if (typeof spec === "string")
      return { nodeType: 3, data: spec, textContent: spec, isConnected: true, parentElement: parent };
    const e = Object.assign(new Element(), {
      nodeType: 1,
      tagName: spec.tag,
      isConnected: true,
      parentElement: parent,
      style: {
        visibility: "visible",
        display: INLINE.has(spec.tag) ? "inline" : "block",
        position: "static",
        opacity: "1",
      },
      attrs: spec.props.attrs ?? {},
      type: spec.props.type,
      value: spec.props.value,
      ownerDocument: { defaultView: view, elementFromPoint: () => null },
      getAttribute(n) {
        return this.attrs[n] ?? null;
      },
      hasAttribute(n) {
        return n in this.attrs;
      },
      matches: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
      getAnimations: () => [],
    });
    e.childNodes = spec.content.map((c) => adopt(c, e));
    e.children = e.childNodes.filter((c) => c.nodeType === 1);
    e.childElementCount = e.children.length;
    e.textContent = e.childNodes.map((c) => c.textContent).join("");
    return e;
  };
  const context = vm.createContext({
    Element,
    WeakRef,
    document: { title: "stub", body: adopt(bodySpec, null) },
    innerWidth: 1000,
    innerHeight: 800,
  });
  context.window = context;
  vm.runInContext(HELPERS, context);
  return context.__mcpA11y();
}

const all = (n) => [n, ...n.children.flatMap(all)];
const texts = (tree) => all(tree).filter((n) => n.role === "text");

test("prose keeps its order, its spacing and one block", () => {
  const nodes = texts(
    walk(el("BODY", el("P", "The ", el("B", "deadliest"), " ", el("B", "war"), " ever."))),
  );
  assert.equal(nodes.map((n) => n.name).join(""), "The deadliest war ever.");
  assert.equal(new Set(nodes.map((n) => n.block)).size, 1);
  assert.equal(new Set(nodes.map((n) => n.nodeId)).size, nodes.length, "each has its own ref");
});

test("paragraphs are separate blocks", () => {
  const nodes = texts(walk(el("BODY", el("DIV", "One", el("B", "!")), el("DIV", "Two", el("B", "!")))));
  assert.equal(new Set(nodes.map((n) => n.block)).size, 2);
});

test("text a control or heading is already named with is not repeated", () => {
  const tree = walk(
    el("BODY", el("BUTTON", el("SPAN", "Save")), el("H2", el("SPAN", "News"))),
  );
  assert.deepEqual(texts(tree), []);
  assert.deepEqual(
    all(tree).filter((n) => ["button", "heading"].includes(n.role)).map((n) => n.name),
    ["Save", "News"],
  );
});

test("a long link keeps all of its text, as nodes inside it", () => {
  const long = "word ".repeat(100).trim();
  const tree = walk(el("BODY", el("A", { props: { attrs: { href: "#" } } }, el("SPAN", long))));
  assert.ok(texts(tree).some((n) => n.name === long));
});

test("script, style and a textarea's default text are not page text", () => {
  const tree = walk(
    el("BODY", el("SCRIPT", "var secret"), el("STYLE", ".a{}"), el("TEXTAREA", { props: { value: "live" } }, "default")),
  );
  assert.ok(!JSON.stringify(texts(tree)).match(/secret|\.a\{\}|default/));
});

test("a password field reports dots, one per character", () => {
  const json = JSON.stringify(
    walk(el("BODY", el("INPUT", { props: { type: "password", value: "hunter2" } }))),
  );
  assert.ok(!json.includes("hunter2"));
  assert.ok(json.includes(`"${"•".repeat(7)}"`));
});
