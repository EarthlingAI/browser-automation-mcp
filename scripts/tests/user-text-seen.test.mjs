// On a page the agent shares with the user, replacing text the user typed is
// allowed only once a result has shown the agent that text. Runs the bridge's
// capture and typing against the real page-side helpers on a fake page, with
// synthetic text only.

import test from "node:test";
import assert from "node:assert/strict";
import {
  BridgeSession,
  execOnLeasedTab,
  printedBy,
  runUnifiedCapture,
  seenUserText,
} from "../../dist/test-exports.mjs";
import { makePage } from "./fake-page.mjs";

const TAB = 5;

function shared(opts, page = makePage(opts)) {
  const session = new BridgeSession();
  let afterWalk = () => {};
  const daemon = {
    peekEnv: () => undefined,
    takeEnv: () => undefined,
    async exec(tabId, c) {
      if (c.kind === "snapshot_capture") {
        const tree = page.walk();
        afterWalk();
        return { tree, cssViewport: tree.cssViewport };
      }
      if (c.kind === "resolve_ref") return page.resolve(c.ref);
      const out = page.act(c.kind, { ...c, shared: { viewed: true } });
      if (out?.refuse) throw Object.assign(new Error(out.refuse), { code: out.refuse });
      return out;
    },
  };
  const ctx = { session, daemon };
  const look = (o = {}) =>
    runUnifiedCapture(ctx, TAB, {
      detail: "standard",
      maxChars: 25_000,
      viewportOnly: false,
      screenshot: "off",
      quality: 70,
      save_to_path: false,
      withTree: true,
      ...o,
    });
  return {
    page,
    session,
    look,
    /** What an action's automatic snapshot does. */
    diff: () => look({ allowDiff: true }),
    replace: (ref, text = "agent") =>
      execOnLeasedTab(ctx, TAB, { kind: "type", ref, text, append: false }),
    append: (ref, text) => execOnLeasedTab(ctx, TAB, { kind: "type", ref, text, append: true }),
    typesDuringNextWalk(fn) {
      afterWalk = () => {
        afterWalk = () => {};
        fn();
      };
    },
  };
}

/** The agent knows the page; then the user types into B and leaves it. */
async function edited(text = "user draft", opts) {
  const s = shared(opts);
  await s.look();
  s.page.userFocuses(s.page.B);
  s.page.userTypes(text);
  s.page.userFocuses(s.page.A);
  return s;
}

const UNSEEN = { code: "user_text_unseen" };

test("a snapshot that showed the user's text allows replacing it", async () => {
  const s = await edited();
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  await s.look();
  await s.replace(s.page.refs.B);
  assert.equal(s.page.B.value, "agent");
});

test("a find, a later part or another scope that leaves the field out does not", async () => {
  for (const o of [{ find: "nothing here" }, { from: "C" }, { scope: "C" }]) {
    const s = await edited();
    for (const k of ["from", "scope"]) if (o[k]) o[k] = s.page.refs.C;
    const { payload } = await s.look(o);
    assert.ok(!payload.tree.includes("user draft"));
    await assert.rejects(s.replace(s.page.refs.B), UNSEEN, JSON.stringify(o));
    assert.equal(s.page.B.value, "user draft");
    await s.append(s.page.refs.B, "!");
  }
});

test("a find that returns the field does", async () => {
  const s = await edited();
  await s.look({ find: "user draft" });
  await s.replace(s.page.refs.B);
});

test("text cut for length is seen only once shown whole", async () => {
  const s = await edited("long ".repeat(400) + "END");
  await s.look();
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  await s.look({ scope: s.page.refs.B, maxChars: 2000 });
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN, "still too small a budget");
  await s.look({ scope: s.page.refs.B });
  await s.replace(s.page.refs.B);
});

test("text typed after the walk, while its snapshot is on the way, stays unseen", async () => {
  const s = await edited();
  s.typesDuringNextWalk(() => {
    s.page.userFocuses(s.page.B);
    s.page.userTypes(" and more");
    s.page.userFocuses(s.page.A);
  });
  await s.look();
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
});

test("an automatic change report counts when it prints the text, not when it leaves it out", async () => {
  const s = await edited();
  const { payload } = await s.diff();
  assert.match(payload.tree, /^Δ[^]*user draft/);
  await s.replace(s.page.refs.B);

  const quiet = await edited();
  await quiet.look({ find: "nothing here" }); // the baseline now has the text
  assert.equal((await quiet.diff()).payload.tree, "Δ no changes");
  await assert.rejects(quiet.replace(quiet.page.refs.B), UNSEEN);
});

test("text the user cleared counts as seen once the field is shown", async () => {
  const s = await edited("x");
  s.page.userFocuses(s.page.B);
  s.page.B.value = "";
  s.page.userTypes("");
  s.page.userFocuses(s.page.A);
  await s.look({ find: "nothing here" });
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  await s.look();
  await s.replace(s.page.refs.B);
});

test("an editor's text is seen when all of its paragraphs are", async () => {
  const s = shared({ paragraphs: ["one", "two", "three", "four", "five", "six"] });
  await s.look();
  s.page.userEdits(5, "user ending");
  await s.look({ find: "user ending" });
  await assert.rejects(s.replace(s.page.refs.E), UNSEEN, "the beginning was not shown");
  await s.look({ scope: s.page.refs.E });
  await s.replace(s.page.refs.E);
});

test("what one agent session saw is not credited to another", async () => {
  const s = await edited();
  const other = shared({}, s.page);
  await other.look({ find: "nothing here" });
  await s.look();
  await assert.rejects(other.replace(s.page.refs.B), UNSEEN);
  await other.look();
  await s.replace(s.page.refs.B, "from s");
  await other.replace(s.page.refs.B, "the first agent's text is not the user's");
});

test("text in the field before the agent first looked is not replaced unseen", async () => {
  const s = shared();
  s.page.B.value = "typed earlier";
  await s.look({ find: "nothing here" });
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  await s.look();
  await s.replace(s.page.refs.B);
});

test("text that changed with no input event, as an editor's own paste does, is unseen", async () => {
  const s = await edited();
  await s.look();
  s.page.B.value = "user draft and a paste";
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  assert.equal(s.page.B.value, "user draft and a paste");
  await s.look();
  await s.replace(s.page.refs.B);
});

test("the agent may replace its own text, until someone changes it", async () => {
  const s = shared();
  await s.look();
  await s.replace(s.page.refs.B, "one");
  await s.replace(s.page.refs.B, "two");
  s.page.B.value = ""; // the page took the message
  await s.replace(s.page.refs.B, "three");
  s.page.userFocuses(s.page.B);
  s.page.userTypes(" mine");
  s.page.userFocuses(s.page.A);
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
});

test("a refusal names the whole editor, which the ref typed into may be only a part of", async () => {
  const s = shared({ paragraphs: ["one", "two"] });
  s.page.userEdits(1, "user text");
  const editor = s.page.walk().children.find((n) => n.name === "E");
  const out = s.page.act("type", {
    ref: editor.children[1].nodeId,
    text: "x",
    append: false,
    shared: { viewed: true },
  });
  assert.deepEqual(out, { refuse: "user_text_unseen", ref: editor.nodeId });
});

test("a password counts as seen by its dots, and never leaves the page", async () => {
  const s = shared();
  s.page.B.type = "password";
  await s.look();
  s.page.userFocuses(s.page.B);
  s.page.userTypes("hunter2");
  s.page.userFocuses(s.page.A);
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  const { payload } = await s.look();
  assert.match(payload.tree, /"•{7}"/);
  assert.ok(!JSON.stringify(s.page.walk()).includes("hunter2"));
  await s.replace(s.page.refs.B, "right one");
});

test("a budget that cuts the field by a few characters does not count", async () => {
  const s = await edited("x".repeat(1995));
  await s.look({ scope: s.page.refs.B, maxChars: 2000 });
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
});

test("a change report that cuts the new text does not count", async () => {
  const s = await edited("start ".repeat(300));
  await s.look({ scope: s.page.refs.B });
  s.page.userFocuses(s.page.B);
  s.page.userTypes("more ".repeat(300));
  s.page.userFocuses(s.page.A);
  await s.look({ find: "nothing here" });
  s.page.userFocuses(s.page.B);
  s.page.userTypes("last");
  s.page.userFocuses(s.page.A);
  assert.match((await s.diff()).payload.tree, /^Δ .*1 changed[^]*last"$/m);
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
});

test("an editor's own label is not its text, and values past a cut list were not shown", () => {
  const raw = (children, text, name) => ({
    nodeId: "1",
    role: "textbox",
    name,
    userText: { stamp: "s", text },
    children,
  });
  const child = { nodeId: "2", role: "text", name: "note", children: [] };
  const labelled = raw([child], "note", "note");
  const line = { ref: "1", role: "textbox", name: "note" };
  assert.equal(seenUserText(labelled, printedBy(line)).size, 0, "only the label was shown");
  const both = printedBy({ ...line, children: [{ ref: "2", role: "text", name: "note" }] });
  assert.equal(seenUserText(labelled, both).get("1"), "s");

  const values = Array.from({ length: 50 }, (_, i) => `cell ${i}`);
  const table = raw([], values.join(""), "");
  const row = { ref: "1", role: "row", values };
  assert.equal(seenUserText(table, printedBy(row)).size, 1);
  assert.equal(seenUserText(table, printedBy(row, 100)).size, 0, "the list was cut");
});

/** An editor of two paragraphs with something put into the first, shown whole. */
async function editorWith(...added) {
  const s = shared({ paragraphs: ["Hello ", "bye"] });
  const el = s.page.addToEditor(0, ...added);
  await s.look();
  return { ...s, el, ref: s.page.refs.E };
}

test("an editor counts as shown when its parts are shown by their labels", async () => {
  for (const added of [
    ["SPAN", {}, "Ana Example"],
    ["SPAN", { role: "link", "aria-label": "Mention Ana Example" }, "Ana Example"],
    ["BUTTON", { "aria-label": "Copy code" }, "Copy"],
    ["SPAN", { "aria-hidden": "true" }, "Write something"],
    ["SPAN", {}, "\u200b"],
  ]) {
    const s = await editorWith(...added);
    await s.replace(s.ref);
    assert.equal(s.page.E.textContent, "agent", JSON.stringify(added));
  }
  const s = await editorWith("BUTTON", { "aria-label": "Copy code ".repeat(200) }, "Copy");
  await assert.rejects(s.replace(s.ref), UNSEEN, "the label was cut");
});

test("text folded away in an editor is never counted as shown", async () => {
  const s = await editorWith("SPAN", {}, "folded", { isContentEditable: true, style: { display: "none" } });
  await s.look({ scope: s.ref });
  await assert.rejects(s.replace(s.ref), UNSEEN);
  await s.append(s.ref, " more");
});

test("a field inside an editor is part of what has to be shown, and of what can change", async () => {
  const s = await editorWith("INPUT", {}, "", { type: "text", value: "note ".repeat(300) + "END" });
  await assert.rejects(s.replace(s.ref), UNSEEN, "its text was cut");
  await s.look({ scope: s.ref });
  s.el.value = "typed since";
  await assert.rejects(s.replace(s.ref), UNSEEN);
  await s.look();
  await s.replace(s.ref);
});

test("a control that holds no typed text is set freely", async () => {
  for (const [type, value] of [["range", "50"], ["color", "#ff0000"]]) {
    const s = shared();
    Object.assign(s.page.B, { type, value });
    await s.look({ find: "nothing here" });
    await s.replace(s.page.refs.B, "80");
  }
});

test("text a page brings back when the field is focused is not replaced unseen", async () => {
  const s = shared();
  await s.look();
  s.page.userFocuses(s.page.A);
  const focus = s.page.B.focus;
  s.page.B.focus = function () {
    focus.call(this);
    this.value ||= "restored draft";
  };
  await assert.rejects(s.replace(s.page.refs.B), UNSEEN);
  assert.equal(s.page.B.value, "restored draft");
  assert.equal(s.page.doc.activeElement, s.page.A);
});

test("a hidden page control in an editor holds no typed text; a hidden field does", async () => {
  const hidden = { style: { opacity: "0" } };
  const s = await editorWith("BUTTON", {}, "Copy", hidden);
  await s.replace(s.ref);
  const f = await editorWith("INPUT", {}, "", { type: "text", value: "typed", ...hidden });
  await assert.rejects(f.replace(f.ref), UNSEEN);
});

test("an editor's text that equals its label is printed as its text", async () => {
  const s = shared({ paragraphs: ["E"] });
  const { payload } = await s.look();
  assert.match(payload.tree, /textbox "E" \[ref=\d+\]\n\s+- textbox "E"/);
  await s.replace(s.page.refs.E);
});

test("a draft that shows only while its field is focused is not replaced", async () => {
  for (const draft of ["user draft", "👍", "- 5"]) {
    const s = shared();
    s.page.B.value = "5";
    await s.look();
    s.page.userFocuses(s.page.A);
    const { focus } = s.page.B;
    s.page.B.focus = function () {
      focus.call(this);
      this.value = draft;
    };
    s.page.A.focus = function () {
      focus.call(this);
      s.page.B.value = "5";
    };
    await assert.rejects(s.replace(s.page.refs.B), UNSEEN, draft);
    assert.equal(s.page.B.value, "5");
    assert.equal(s.page.doc.activeElement, s.page.A);
  }
});

test("an amount that drops its separators while edited can be replaced", async () => {
  const s = shared();
  s.page.B.value = "$1,000.00";
  await s.look();
  const { focus } = s.page.B;
  s.page.B.focus = function () {
    focus.call(this);
    this.value = "1000.00";
  };
  await s.replace(s.page.refs.B, "2");
  assert.equal(s.page.B.value, "2");
});

test("a filled field the page marks aria-hidden or inert keeps its editor from being replaced", async () => {
  for (const attrs of [{ "aria-hidden": "true" }, { inert: "" }]) {
    const field = { type: "text", value: "typed" };
    const s = await editorWith("INPUT", attrs, "", field);
    await s.look({ scope: s.ref, detail: "full" });
    await assert.rejects(s.replace(s.ref), UNSEEN, "the field itself");
    assert.equal(s.el.value, "typed");
    const inner = { ...field, tagName: "INPUT", nodeType: 1, isContentEditable: false };
    const around = await editorWith("SPAN", attrs, "", {
      querySelectorAll: (sel) => (sel.includes("input") ? [inner] : []),
    });
    await assert.rejects(around.replace(around.ref), UNSEEN, "a field within");
    inner.value = "";
    await around.look();
    await around.replace(around.ref);
  }
});

test("an append never rewrites the editor, whatever stops the browser's own typing", () => {
  const stops = {
    "no focus": (p) => (p.E.focus = () => {}),
    "no execCommand": (p) => (p.doc.execCommand = () => false),
    "selection throws": (p) =>
      (p.doc.createRange = () => {
        throw new Error("no range");
      }),
    "selection ignored": (p) => {
      const all = p.doc.createRange();
      all.selectNodeContents(p.E);
      p.doc.defaultView.getSelection = () => ({
        rangeCount: 1,
        getRangeAt: () => all,
        removeAllRanges() {},
        addRange() {},
      });
    },
  };
  for (const [name, stop] of Object.entries(stops)) {
    const { page } = shared({ paragraphs: ["one"] });
    const inner = page.addToEditor(0, "INPUT", {}, "", { type: "text", value: "user text" });
    let typedOver = false;
    page.doc.execCommand = () => (typedOver = true);
    stop(page);
    const [p] = page.E.childNodes;
    const opts = { ref: page.refs.E, append: true, shared: { viewed: true } };
    if (name !== "no execCommand") {
      assert.match(page.act("focus_ref", opts).error, /nothing was typed/, `trusted: ${name}`);
    }
    page.act("shared_end", {});
    page.act("type", { ...opts, text: "agent" });
    assert.equal(typedOver, false, name);
    assert.equal(page.E.childNodes[0], p, name);
    assert.ok(p.childNodes.includes(inner), name);
    assert.match(page.E.textContent, /agent$/, name);
  }
});

test("adding text to an editor does not make a field in it the agent's own", async () => {
  const s = shared({ paragraphs: [" "] });
  s.page.addToEditor(0, "INPUT", {}, "", { type: "text", value: "user text" });
  await s.look({ find: "nothing here" });
  s.page.doc.execCommand = (_cmd, _ui, text) => {
    s.page.E.childNodes[0].childNodes[0].data = text;
    return true;
  };
  s.page.act("type", { ref: s.page.refs.E, text: "hi", append: true, shared: { viewed: true } });
  await assert.rejects(s.replace(s.page.refs.E), UNSEEN);
});
