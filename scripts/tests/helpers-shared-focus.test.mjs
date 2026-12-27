// Page-side shared focus (helpers.js, "shared focus"). On an engine page the
// user is viewing, an agent input action never moves where the user's typing
// goes and never overwrites text the user typed. helpers.js is an injected
// IIFE, so it runs here in a bare VM context over a small fake document: focus
// and blur are tracked on `document.activeElement`, and every event an element
// receives is logged, so the tests pin the site-visible sequence too.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HELPERS = fs.readFileSync(
  fileURLToPath(new URL("../../browser-extension/inject/helpers.js", import.meta.url)),
  "utf8",
);

const VIEWED = { shared: { viewed: true } };
const UNVIEWED = { shared: { viewed: false } };

/** A page with three text fields (A, B, C) and the helpers loaded on it. */
function makePage() {
  const log = [];
  class Element {}
  class Event {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  }
  class KeyboardEvent extends Event {}
  class MouseEvent extends Event {}
  const style = { visibility: "visible", display: "block", position: "static", opacity: "1" };
  const listeners = {};
  const doc = {
    title: "fake",
    defaultView: { getComputedStyle: () => style },
    elementFromPoint: () => null,
    activeElement: null,
    addEventListener(type, fn) {
      (listeners[type] ??= []).push(fn);
    },
  };
  let body;
  const make = (tag, label, extra = {}) =>
    Object.assign(new Element(), {
      nodeType: 1,
      tagName: tag,
      label,
      attrs: { "aria-label": label },
      isConnected: true,
      isContentEditable: false,
      shadowRoot: null,
      parentElement: null,
      children: [],
      childNodes: [],
      childElementCount: 0,
      textContent: "",
      ownerDocument: doc,
      hooks: {},
      getAttribute(n) {
        return this.attrs[n] ?? null;
      },
      hasAttribute(n) {
        return n in this.attrs;
      },
      matches: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 20 }),
      getAnimations: () => [],
      querySelector: () => null,
      contains(o) {
        return o === this;
      },
      focus() {
        const prev = doc.activeElement;
        if (prev === this) return;
        if (prev && prev !== body) log.push(`blur ${prev.label}`);
        doc.activeElement = this;
        log.push(`focus ${this.label}`);
      },
      blur() {
        if (doc.activeElement !== this) return;
        doc.activeElement = body;
        log.push(`blur ${this.label}`);
      },
      dispatchEvent(ev) {
        log.push(`${ev.type} ${this.label}${ev.key ? ` ${ev.key}` : ""}`);
        this.hooks[ev.type]?.();
        return true;
      },
      ...extra,
    });
  const field = (label) =>
    make("INPUT", label, {
      type: "text",
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
      selectionDirection: "none",
      setSelectionRange(s, e, d) {
        this.selectionStart = s;
        this.selectionEnd = e;
        this.selectionDirection = d;
      },
      select() {
        this.selectionStart = 0;
        this.selectionEnd = this.value.length;
      },
    });
  const A = field("A");
  const B = field("B");
  const C = field("C");
  body = make("BODY", "body");
  body.children = body.childNodes = [A, B, C];
  body.childElementCount = 3;
  doc.body = body;
  doc.activeElement = body;

  const context = vm.createContext({
    Element,
    Event,
    KeyboardEvent,
    MouseEvent,
    WeakRef,
    document: doc,
    innerWidth: 1000,
    innerHeight: 800,
  });
  context.window = context;
  context.top = context;
  vm.runInContext(HELPERS, context);

  const page = {
    A,
    B,
    C,
    body,
    log,
    doc,
    refs: {},
    act: (kind, opts) => JSON.parse(JSON.stringify(context.__mcpAct(kind, opts) ?? null)),
    snapshot() {
      const tree = context.__mcpA11y({ shared: true });
      for (const n of tree.children) page.refs[n.name] = n.nodeId;
    },
    /** The user clicks into a field through the viewer and puts the caret somewhere. */
    userFocuses(el, caret = el.value.length) {
      el.focus();
      el.setSelectionRange(caret, caret, "none");
      log.length = 0;
    },
    /** The user types through the viewer: a trusted input event on their focus. */
    userTypes(text) {
      const el = doc.activeElement;
      el.value += text;
      const ev = { type: "input", isTrusted: true, target: el, composedPath: () => [el] };
      for (const fn of listeners.input ?? []) fn(ev);
      log.length = 0;
    },
    /** A trusted pointer/key event on `el` (the user's, or the agent's CDP input). */
    fire(type, el, extra = {}) {
      const ev = { type, isTrusted: true, target: el, composedPath: () => [el], ...extra };
      for (const fn of listeners[type] ?? []) fn(ev);
    },
    /** A trusted input event the agent's CDP insert causes on `el`. */
    trustedInsert(el, text) {
      el.value += text;
      const ev = { type: "input", isTrusted: true, target: el, composedPath: () => [el] };
      for (const fn of listeners.input ?? []) fn(ev);
    },
  };
  page.snapshot();
  return page;
}

test("viewed: a synthetic type puts the user's focus and caret back in the same task", () => {
  const p = makePage();
  p.A.value = "hello";
  p.userFocuses(p.A, 3);
  const out = p.act("type", { ref: p.refs.B, text: "Bob", append: false, ...VIEWED });
  assert.equal(out.typed, "Bob");
  assert.deepEqual(out.shared, { restored: true, before: "" }, "the background re-reads after the settle");
  assert.equal(p.B.value, "Bob");
  assert.equal(p.doc.activeElement, p.A, "the user's typing still goes to A");
  assert.equal(p.A.selectionStart, 3);
  assert.equal(p.A.selectionEnd, 3);
  assert.equal(p.A.value, "hello");
  assert.deepEqual(p.log, ["blur A", "focus B", "input B", "change B", "blur B", "focus A"]);
});

test("viewed: typing into the user's own focused field is refused user_typing_here, untouched", () => {
  const p = makePage();
  p.A.value = "mine";
  p.userFocuses(p.A);
  const out = p.act("type", { ref: p.refs.A, text: "agent", append: true, ...VIEWED });
  assert.deepEqual(out, { refuse: "user_typing_here" });
  assert.equal(p.A.value, "mine");
  assert.deepEqual(p.log, []);
  // Evaluated per call: once the user's focus leaves, the field is usable.
  p.userFocuses(p.C);
  assert.equal(p.act("type", { ref: p.refs.A, text: "!", append: true, ...VIEWED }).typed, "!");
  assert.equal(p.A.value, "mine!");
});

test("a replace of text the user typed since the last snapshot is refused until a snapshot; append is allowed", () => {
  const p = makePage();
  p.userFocuses(p.B);
  p.userTypes("draft");
  p.userFocuses(p.A);
  assert.deepEqual(p.act("type", { ref: p.refs.B, text: "x", append: false, ...VIEWED }), {
    refuse: "user_text_unseen",
  });
  assert.equal(p.B.value, "draft");
  assert.equal(p.act("type", { ref: p.refs.B, text: " more", append: true, ...VIEWED }).typed, " more");
  assert.equal(p.B.value, "draft more");
  p.snapshot();
  assert.equal(p.act("type", { ref: p.refs.B, text: "final", append: false, ...VIEWED }).typed, "final");
  assert.equal(p.B.value, "final");
});

test("unviewed or outside the engine role: typing acts exactly as before", () => {
  for (const extra of [UNVIEWED, {}]) {
    const p = makePage();
    p.userFocuses(p.A);
    const out = p.act("type", { ref: p.refs.B, text: "Bob", append: false, ...extra });
    assert.equal(out.shared, undefined);
    assert.equal(p.doc.activeElement, p.B, "focus stays where the agent typed");
    assert.deepEqual(p.log, ["blur A", "focus B", "input B", "change B"]);
  }
  const p = makePage();
  p.userFocuses(p.A);
  assert.equal(p.act("type", { ref: p.refs.A, text: "x", ...UNVIEWED }).typed, "x", "no user_typing_here unviewed");
});

test("viewed: a key goes to the agent's virtual focus, else the page body, never the user's field", () => {
  const p = makePage();
  p.userFocuses(p.A);
  p.act("press_key", { key: "Escape", ...VIEWED });
  assert.deepEqual(p.log, ["keydown body Escape", "keyup body Escape"], "no virtual focus yet");
  p.act("type", { ref: p.refs.B, text: "q", ...VIEWED });
  p.log.length = 0;
  p.act("press_key", { key: "Enter", ...VIEWED });
  assert.deepEqual(p.log, ["keydown B Enter", "keyup B Enter"]);
  assert.equal(p.doc.activeElement, p.A);
  // Unviewed: today's path, the real focus.
  p.log.length = 0;
  p.act("press_key", { key: "Enter", ...UNVIEWED });
  assert.deepEqual(p.log, ["keydown A Enter", "keyup A Enter"]);
});

test("viewed: a click whose handler moves focus gives it back; the moved-to field becomes the virtual focus", () => {
  const p = makePage();
  p.C.hooks.click = () => p.C.focus();
  p.userFocuses(p.A, 0);
  p.act("click", { ref: p.refs.C, ...VIEWED });
  assert.equal(p.doc.activeElement, p.A);
  p.log.length = 0;
  p.act("press_key", { key: "a", ...VIEWED });
  assert.deepEqual(p.log, ["keydown C a", "keyup C a"]);
});

test("trusted: shared_begin saves, shared_end always restores and records where the action left focus", () => {
  const p = makePage();
  p.userFocuses(p.A, 2);
  p.A.value = "abcd";
  assert.deepEqual(p.act("shared_begin", VIEWED), { saved: true });
  p.C.focus(); // the CDP click lands on C
  // shared_end takes no viewed flag: a view closed mid-action still restores.
  assert.deepEqual(p.act("shared_end", {}), { restored: true });
  assert.equal(p.doc.activeElement, p.A);
  assert.equal(p.A.selectionStart, 2);
  p.log.length = 0;
  p.act("press_key", { key: "Tab", ...VIEWED });
  assert.deepEqual(p.log, ["keydown C Tab", "keyup C Tab"]);
});

test("trusted key: focus moves to the virtual focus for the key and back after", () => {
  const p = makePage();
  p.userFocuses(p.A);
  p.act("type", { ref: p.refs.B, text: "x", ...VIEWED });
  p.log.length = 0;
  p.act("shared_begin", { key: true, ...VIEWED });
  assert.equal(p.doc.activeElement, p.B, "the CDP key reaches B");
  p.act("shared_end", {});
  assert.equal(p.doc.activeElement, p.A);
});

test("trusted type: the agent's own trusted insert is not taken for the user's typing", () => {
  const p = makePage();
  p.userFocuses(p.A);
  const prep = p.act("focus_ref", { ref: p.refs.B, append: false, ...VIEWED });
  assert.deepEqual(prep.shared, { saved: true, before: "" });
  assert.equal(p.doc.activeElement, p.B);
  p.trustedInsert(p.B, "hi");
  assert.deepEqual(p.act("shared_end", { ref: p.refs.B }), { restored: true });
  assert.equal(p.doc.activeElement, p.A);
  assert.equal(p.act("type", { ref: p.refs.B, text: "again", append: false, ...VIEWED }).typed, "again");
  assert.deepEqual(p.act("read_text", { ref: p.refs.B }), { text: "again" });
});

test("trusted type: refusals apply before anything moves", () => {
  const p = makePage();
  p.userFocuses(p.A);
  assert.deepEqual(p.act("focus_ref", { ref: p.refs.A, ...VIEWED }), { refuse: "user_typing_here" });
  assert.equal(p.doc.activeElement, p.A);
  assert.deepEqual(p.act("user_focus", VIEWED), { present: true });
});

test("the user clicking into the agent's field takes it back: the next agent type keeps their focus there", () => {
  const p = makePage();
  p.userFocuses(p.B);
  p.act("type", { ref: p.refs.A, text: "agent", ...VIEWED }); // virtual = A, user back in B
  assert.equal(p.doc.activeElement, p.B);
  p.fire("pointerdown", p.A); // the user clicks into A to correct it
  p.userFocuses(p.A, 2);
  p.act("type", { ref: p.refs.C, text: "c", ...VIEWED });
  assert.equal(p.doc.activeElement, p.A, "the user's typing still goes to A, not C");
  assert.equal(p.A.selectionStart, 2);
  assert.deepEqual(p.act("type", { ref: p.refs.A, text: "x", append: true, ...VIEWED }), {
    refuse: "user_typing_here",
  });
});

test("a Tab from the user ends the claim too; the agent's own trusted input inside a bracket does not", () => {
  const p = makePage();
  p.userFocuses(p.B);
  p.act("type", { ref: p.refs.A, text: "agent", ...VIEWED });
  // The agent's CDP click on A, bracketed even on an unviewed page: still the agent's.
  assert.deepEqual(p.act("shared_begin", UNVIEWED), { saved: false });
  p.fire("pointerdown", p.A);
  p.act("shared_end", {});
  p.userFocuses(p.A);
  p.act("type", { ref: p.refs.C, text: "c", ...VIEWED });
  assert.equal(p.doc.activeElement, p.C, "A was still the agent's field");
  // Now the user presses Tab on the page: the claim on C ends.
  p.fire("keydown", p.B, { key: "Tab" });
  p.userFocuses(p.C);
  p.act("type", { ref: p.refs.B, text: "b", ...VIEWED });
  assert.equal(p.doc.activeElement, p.C);
});

test("settled: a page that moves focus by itself after the restore gets the user's focus back once more", () => {
  const p = makePage();
  p.userFocuses(p.A, 1);
  p.A.value = "ab";
  p.act("type", { ref: p.refs.B, text: "x", ...VIEWED });
  assert.equal(p.doc.activeElement, p.A);
  p.B.focus(); // the page's own later task (an editor's selection commit)
  assert.deepEqual(p.act("shared_settled", {}), { reRestored: true });
  assert.equal(p.doc.activeElement, p.A);
  assert.equal(p.A.selectionStart, 1);
  // Once only: a second settle has nothing to restore.
  p.B.focus();
  assert.deepEqual(p.act("shared_settled", {}), { reRestored: false });
});

test("settled: a user pointer or key since the restore stands; an unmoved focus is left alone", () => {
  const p = makePage();
  p.userFocuses(p.A);
  p.act("type", { ref: p.refs.B, text: "x", ...VIEWED });
  assert.deepEqual(p.act("shared_settled", {}), { reRestored: false });
  p.act("type", { ref: p.refs.B, text: "y", append: true, ...VIEWED });
  p.fire("pointerdown", p.C);
  p.C.focus(); // the user clicked C
  assert.deepEqual(p.act("shared_settled", {}), { reRestored: false });
  assert.equal(p.doc.activeElement, p.C);
});

test("settled: also after a trusted action's shared_end", () => {
  const p = makePage();
  p.userFocuses(p.A);
  p.act("focus_ref", { ref: p.refs.B, append: false, ...VIEWED });
  p.trustedInsert(p.B, "hi");
  p.act("shared_end", { ref: p.refs.B });
  p.B.focus();
  assert.deepEqual(p.act("shared_settled", {}), { reRestored: true });
  assert.equal(p.doc.activeElement, p.A);
});
