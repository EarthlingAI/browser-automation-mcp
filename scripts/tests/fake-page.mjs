// A small fake document with the page-side helpers (helpers.js, an injected
// IIFE) loaded into it in a bare VM context. Focus and blur are tracked on
// `document.activeElement`, and every event an element receives is logged.

import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const HELPERS = fs.readFileSync(
  fileURLToPath(new URL("../../browser-extension/inject/helpers.js", import.meta.url)),
  "utf8",
);

/**
 * A page with three text fields (A, B, C) and the helpers loaded on it. Given
 * `paragraphs`, it also has a rich-text editor E holding one `<p>` for each.
 */
export function makePage({ paragraphs } = {}) {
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
  let ranges = [];
  const selection = {
    get rangeCount() {
      return ranges.length;
    },
    getRangeAt: (i) => ranges[i],
    removeAllRanges: () => (ranges = []),
    addRange: (range) => (ranges = [range]),
  };
  const doc = {
    title: "fake",
    defaultView: {
      getComputedStyle: (el) => ({ ...style, ...el.style }),
      getSelection: () => selection,
    },
    createRange: () => ({
      selectNodeContents(el) {
        Object.assign(this, { startContainer: el, endContainer: el, collapsed: false });
      },
      collapse() {
        this.collapsed = true;
      },
    }),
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
      append(data) {
        const text = { nodeType: 3, data, textContent: data, isConnected: true, parentElement: this };
        this.childNodes = [...this.childNodes, text];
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
  let E;
  if (paragraphs) {
    E = make("DIV", "E", { isContentEditable: true });
    E.children = E.childNodes = paragraphs.map((data) => {
      const text = { nodeType: 3, data, isConnected: true };
      // Part of an editor takes no focus of its own.
      const p = make("P", "", { attrs: {}, isContentEditable: true, parentElement: E, focus() {} });
      text.parentElement = p;
      p.childNodes = [text];
      Object.defineProperty(p, "textContent", {
        get: () => p.childNodes.map((n) => n.data ?? n.textContent).join(""),
        set: (data) => {
          text.data = data;
          p.childNodes = [text];
        },
      });
      return p;
    });
    E.childElementCount = paragraphs.length;
    Object.defineProperty(E, "textContent", {
      get: () => E.childNodes.map((n) => n.textContent).join(""),
      set: (data) => {
        const text = { nodeType: 3, data, textContent: data, isConnected: true, parentElement: E };
        E.children = [];
        E.childNodes = [text];
        E.childElementCount = 0;
      },
    });
    body.children.push(E);
  }
  body.childElementCount = body.children.length;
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
    E,
    body,
    log,
    doc,
    refs: {},
    act: (kind, opts) => JSON.parse(JSON.stringify(context.__mcpAct(kind, opts) ?? null)),
    resolve: (ref) => context.__mcpResolveRef(ref),
    walk: () => JSON.parse(JSON.stringify(context.__mcpA11y({ shared: true }))),
    snapshot() {
      const tree = page.walk();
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
    /** The user edits one paragraph of the editor. */
    userEdits(index, text) {
      E.childNodes[index].childNodes[0].data = text;
      const ev = { type: "input", isTrusted: true, target: E, composedPath: () => [E] };
      for (const fn of listeners.input ?? []) fn(ev);
    },
    /** Put an element (with `text` in it) at the end of one paragraph of the editor. */
    addToEditor(index, tag, attrs, text = "", extra = {}) {
      const p = E.childNodes[index];
      const el = make(tag, tag, { attrs, parentElement: p, textContent: text, ...extra });
      if (text) el.childNodes = [{ nodeType: 3, data: text, isConnected: true, parentElement: el }];
      p.childNodes = [...p.childNodes, el];
      p.children = [...p.children, el];
      p.childElementCount++;
      E.querySelectorAll = () =>
        E.children.flatMap((c) => c.children).filter((c) => c.tagName === "INPUT");
      return el;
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
