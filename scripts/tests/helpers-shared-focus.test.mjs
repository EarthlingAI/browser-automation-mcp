// Page-side shared focus (helpers.js, "shared focus"). On an engine page the
// user is viewing, an agent input action never moves where the user's typing
// goes and never overwrites text the user typed. helpers.js is an injected
// IIFE, so it runs here in a bare VM context over a small fake document: focus
// and blur are tracked on `document.activeElement`, and every event an element
// receives is logged, so the tests pin the site-visible sequence too.

import test from "node:test";
import assert from "node:assert/strict";
import { makePage } from "./fake-page.mjs";

const VIEWED = { shared: { viewed: true } };
const UNVIEWED = { shared: { viewed: false } };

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

test("a replace of text the user typed is refused until its stamp comes back; append is allowed", () => {
  const p = makePage();
  p.userFocuses(p.B);
  p.userTypes("draft");
  p.userFocuses(p.A);
  const refused = { refuse: "user_text_unseen", ref: p.refs.B };
  assert.deepEqual(p.act("type", { ref: p.refs.B, text: "x", append: false, ...VIEWED }), refused);
  assert.equal(p.B.value, "draft");
  assert.equal(p.act("type", { ref: p.refs.B, text: " more", append: true, ...VIEWED }).typed, " more");
  assert.equal(p.B.value, "draft more");
  // The walk stamps the field; only a bridge that showed the text returns the
  // stamp, and the user's next keystroke makes it worthless.
  const stampOf = () => p.walk().children.find((n) => n.name === "B").userText;
  const { stamp, text } = stampOf();
  assert.equal(text, "draft more");
  const replace = (seen) => p.act("type", { ref: p.refs.B, text: "final", append: false, seen, ...VIEWED });
  assert.deepEqual(replace(["other:1"]), refused);
  p.userFocuses(p.B);
  p.userTypes("!");
  p.userFocuses(p.A);
  assert.deepEqual(replace([stamp]), refused);
  assert.equal(replace([stampOf().stamp]).typed, "final");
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

test("trusted type: the text it leaves is replaced only once shown, for the user's keys can land in it", () => {
  const p = makePage();
  p.userFocuses(p.A);
  const prep = p.act("focus_ref", { ref: p.refs.B, append: false, ...VIEWED });
  assert.deepEqual(prep.shared, { saved: true, before: "" });
  assert.equal(p.doc.activeElement, p.B);
  p.trustedInsert(p.B, "hi");
  assert.deepEqual(p.act("shared_end", { ref: p.refs.B }), { restored: true });
  assert.equal(p.doc.activeElement, p.A);
  const again = (seen) => p.act("type", { ref: p.refs.B, text: "again", append: false, seen, ...VIEWED });
  assert.equal(again([]).refuse, "user_text_unseen");
  const { stamp } = p.walk().children.find((n) => n.name === "B").userText;
  assert.equal(again([stamp]).typed, "again");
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

/** The page types where its focus is, as a browser's execCommand does. */
function withExecCommand(p) {
  p.doc.execCommand = (_cmd, _ui, text) => {
    const el = p.doc.activeElement;
    if (el.tagName === "INPUT") el.value += text;
    else el.typed = text;
    return true;
  };
}

test("typing into part of an editor goes to that editor, never to the field the user is in", () => {
  for (const append of [true, false]) {
    const p = makePage({ paragraphs: ["one", "two"] });
    withExecCommand(p);
    p.A.value = "user draft";
    p.userFocuses(p.A);
    const editor = p.walk().children.find((n) => n.name === "E");
    const opts = { ref: editor.children[1].nodeId, append, seen: [editor.userText.stamp], ...VIEWED };
    assert.equal(p.act("type", { ...opts, text: "agent" }).typed, "agent");
    assert.equal(p.A.value, "user draft");
    assert.equal(p.E.typed, "agent");
    assert.equal(p.doc.activeElement, p.A);

    // An editor that will not take focus is written to directly instead.
    p.E.focus = () => {};
    const after = p.walk().children.find((n) => n.name === "E").userText.stamp;
    p.act("type", { ...opts, seen: [after], text: "direct" });
    assert.equal(p.A.value, "user draft");
    assert.match(p.E.textContent, /direct/);
  }
});

test("the agent's own focus in an editor is not taken for the user's", () => {
  const p = makePage({ paragraphs: ["one", "two"] });
  const part = p.walk().children.find((n) => n.name === "E").children[1].nodeId;
  p.act("type", { ref: part, text: "a", append: true, ...VIEWED }); // nobody is typing: focus stays
  assert.equal(p.doc.activeElement, p.E);
  assert.equal(p.act("type", { ref: part, text: "b", append: true, ...VIEWED }).typed, "b");
});

test("trusted type: a field that does not take focus stops it, for the text would land elsewhere", () => {
  const p = makePage();
  p.A.value = "user draft";
  p.userFocuses(p.A);
  p.B.focus = () => {};
  const out = p.act("focus_ref", { ref: p.refs.B, append: false, ...VIEWED });
  assert.match(out.error, /did not take focus, so nothing was typed/);
  p.act("shared_end", {});
  assert.equal(p.doc.activeElement, p.A);
});

test("trusted type: one that cannot begin leaves the user's field theirs", () => {
  const p = makePage();
  p.userFocuses(p.A);
  assert.ok(p.act("focus_ref", { ref: "999", append: false, ...VIEWED }).error);
  p.act("shared_end", {}); // always follows
  assert.deepEqual(p.act("type", { ref: p.refs.A, text: "x", append: true, ...VIEWED }), {
    refuse: "user_typing_here",
  });
});

test("trusted type: a field with no caret to place is not appended to over its own text", () => {
  const p = makePage();
  p.B.type = "email";
  p.B.value = "a@example.com";
  p.B.setSelectionRange = () => {
    throw new Error("InvalidStateError");
  };
  const out = p.act("focus_ref", { ref: p.refs.B, append: true, ...VIEWED });
  assert.match(out.error, /cannot append to ref \S+, a field of type "email"/);
  assert.equal(p.act("focus_ref", { ref: p.refs.B, append: false }).focused, true);
});

test("a field inside an editor is its own: typed into, given its focus back, and not removed under the user", () => {
  const p = makePage({ paragraphs: ["one"] });
  const inner = p.addToEditor(0, "INPUT", {}, "", {
    type: "text",
    value: "caption",
    isContentEditable: true, // as the browser reports it
    setSelectionRange() {},
  });
  p.E.contains = (el) => el === p.E || el === inner;
  const find = (n) => (n.value === "caption" ? n.nodeId : n.children?.map(find).find(Boolean));
  const ref = find(p.walk());
  assert.equal(p.act("focus_ref", { ref, append: true, ...VIEWED }).focused, true);
  assert.equal(p.doc.activeElement, inner);
  p.act("shared_end", {});

  p.fire("pointerdown", inner); // the user takes it
  p.act("type", { ref: p.refs.B, text: "x", append: true, ...VIEWED });
  assert.equal(p.doc.activeElement, inner);
  assert.deepEqual(p.act("type", { ref: p.refs.E, text: "x", append: false, ...VIEWED }), {
    refuse: "user_typing_here",
  });
});
