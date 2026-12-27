/**
 * In-page helpers. Idempotent — re-running is a no-op.
 *
 * Defines these globals on the page's isolated world (or MAIN, per how the
 * service worker injects this):
 *   - globalThis.__mcpA11y()             → raw a11y tree
 *   - globalThis.__mcpAct(kind, opts)    → click/type/hover/scroll/...
 *   - globalThis.__mcpResolveRef(ref)    → liveness probe for a single ref
 *
 * Refs are stable numeric IDs: a given element keeps the same id across every
 * walk (via a persistent WeakMap) and resolves for as long as it stays
 * attached to the DOM — they are not re-derived per snapshot. The daemon's
 * pruner passes these ids straight through as the `ref` the agent sees.
 */

(() => {
  // Versioned guard. On reinjection (chrome.scripting.executeScript pushes
  // helpers.js on every action call), bail out if the same version is already
  // loaded — preserves the in-page ref maps so refs stay stable and resolvable
  // across an action sequence. Bump the integer when changing the in-page
  // contract (new act kind, return-shape change, ref-identity scheme).
  const HELPERS_VERSION = 17;
  if (globalThis.__mcpHelpersVersion === HELPERS_VERSION) return;
  globalThis.__mcpHelpersVersion = HELPERS_VERSION;
  globalThis.__mcpHelpersLoaded = true;

  const NATIVE_ROLES = {
    A: "link",
    BUTTON: "button",
    INPUT: "textbox",
    TEXTAREA: "textbox",
    SELECT: "combobox",
    LABEL: "text",
    H1: "heading",
    H2: "heading",
    H3: "heading",
    H4: "heading",
    H5: "heading",
    H6: "heading",
    IMG: "image",
    NAV: "navigation",
    MAIN: "main",
    ASIDE: "complementary",
    HEADER: "banner",
    FOOTER: "contentinfo",
    UL: "list",
    OL: "list",
    LI: "listitem",
    TABLE: "table",
    TR: "row",
    TD: "cell",
    TH: "columnheader",
    FORM: "form",
    SECTION: "region",
    ARTICLE: "article",
  };

  // Above this, a control or heading that wraps other elements is not named
  // from its text: the text nodes inside it carry it instead (see nameOf).
  const MAX_CONTAINER_NAME_LENGTH = 200;

  const INTERACTIVE_TAGS = new Set([
    "BUTTON",
    "A",
    "INPUT",
    "TEXTAREA",
    "SELECT",
  ]);
  const INTERACTIVE_ROLE_RE =
    /^(button|link|textbox|searchbox|combobox|checkbox|radio|menuitem|menuitemcheckbox|menuitemradio|tab|listbox|option|slider|spinbutton|switch)$/i;

  // Roles whose name is their content, so a wrapper of this kind may be named
  // from the text inside it.
  const NAME_FROM_CONTENT_RE =
    /^(button|link|checkbox|radio|menuitem|menuitemcheckbox|menuitemradio|tab|option|switch|treeitem|heading|text)$/;
  // Controls, whose label stands for their content.
  const LABELLED_CONTROL_RE =
    /^(button|link|checkbox|radio|menuitem|menuitemcheckbox|menuitemradio|tab|option|switch|slider)$/;
  // Elements whose text nodes are not page text (a textarea's is its default
  // value; the live one is reported as the field's value).
  const NO_TEXT_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "TEXTAREA",
  ]);

  function roleOf(el) {
    // The first role listed, bounded: the page chooses this text.
    const explicit = el.getAttribute?.("role")?.trim().split(/\s+/)[0];
    if (explicit) return explicit.slice(0, 40).toLowerCase();
    // A row-scoped TH is the row's header, not a column header — the a11y spec
    // maps <th scope="row"> to rowheader, and the pruner's row-collapse keeps
    // it in the same values: list as the row's data cells.
    if (
      el.tagName === "TH" &&
      el.getAttribute("scope")?.toLowerCase() === "row" // scope attr is case-insensitive per spec
    )
      return "rowheader";
    if (el.tagName === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "button" || t === "submit" || t === "reset") return "button";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (/** @type {HTMLElement} */ (el).isContentEditable) return "textbox";
    return NATIVE_ROLES[el.tagName] || null;
  }

  function isInteractive(el) {
    if (!(el instanceof Element)) return false;
    if (INTERACTIVE_TAGS.has(el.tagName)) return true;
    if (/** @type {HTMLElement} */ (el).isContentEditable) return true;
    const role = el.getAttribute("role");
    return !!(role && INTERACTIVE_ROLE_RE.test(role));
  }

  function nameOf(el) {
    const aria = el.getAttribute?.("aria-label");
    if (aria) return aria.trim();
    const labelled = el.getAttribute?.("aria-labelledby");
    if (labelled) {
      const ref = document.getElementById(labelled);
      if (ref) return (ref.textContent || "").trim();
    }
    if (
      el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT"
    ) {
      if (el.id) {
        const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lab) return (lab.textContent || "").trim();
      }
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) return placeholder.trim();
    }
    if (el.tagName === "IMG") return el.getAttribute("alt") || "";
    const title = el.getAttribute("title");
    if (title) return title.trim();
    // Text-content fallback. An element without element children is a text
    // carrier and is named with all of its text; the bridge owns shortening.
    // A wrapper takes its content's text only where the role is named that way,
    // and only while it is label-sized. Every other wrapper stays nameless,
    // because walkA11y reports the text inside it as nodes of its own.
    // A body that is an editor is named by its page, never by its own text.
    const txt = el.tagName === "BODY" ? "" : (el.textContent || "").trim();
    if (!txt || el.childElementCount === 0) return txt;
    return txt.length <= MAX_CONTAINER_NAME_LENGTH &&
      NAME_FROM_CONTENT_RE.test(roleOf(el) || "")
      ? txt
      : "";
  }

  // Zero-width characters too: editors leave them where the caret can stand.
  const squash = (s) =>
    s.replace(/[\s\u200b-\u200d\u2060]+/g, "").toLowerCase();

  // The text an element's name already tells the agent, squashed, or null when
  // the name leaves its content unsaid. Text nodes below it are reported only
  // where they add to this.
  function saidByName(el, role, name) {
    if (!name) return null;
    const said = squash(name);
    if (LABELLED_CONTROL_RE.test(role)) return said;
    const txt = el.textContent || "";
    return squash(txt) === said ? said : null;
  }

  function valueOf(el) {
    if (
      el.tagName === "INPUT" ||
      el.tagName === "TEXTAREA" ||
      el.tagName === "SELECT"
    ) {
      const value = el.value ?? "";
      // The page shows dots for a password; so does the snapshot.
      return el.type === "password" ? "•".repeat(value.length) : value;
    }
    return undefined;
  }

  // The element's own view — `window.getComputedStyle`/`elementFromPoint` must
  // be called on the document the element actually lives in once the walk
  // descends into a same-origin child frame (its elements belong to the frame's
  // document, not the top one). Falls back to the top `window` for detached
  // nodes. The top `window` stays the reference for top-viewport math
  // (inViewport, offset accumulation) — those are deliberately frame-agnostic.
  function viewOf(el) {
    try {
      return (el.ownerDocument && el.ownerDocument.defaultView) || window;
    } catch {
      return window;
    }
  }

  // True when an opacity of 0 is only where an unfinished animation or
  // transition currently stands, not where it ends (HELPERS_VERSION 14). The
  // browser does not advance animations in a tab that is not being rendered, so
  // content entering with an opacity animation sits at its first frame for as
  // long as the tab stays in the background; pruning it would return an empty
  // tree for a page that is fully there. An animation that ends at 0 (a fade
  // out) still counts as hidden, as does one that has finished.
  function opacityIsArriving(el) {
    let animations;
    try {
      animations = el.getAnimations?.() || [];
    } catch {
      return false;
    }
    for (const animation of animations) {
      if (animation.playState === "finished" || animation.playState === "idle")
        continue;
      let frames;
      try {
        frames = animation.effect?.getKeyframes?.() || [];
      } catch {
        continue;
      }
      if (!frames.some((frame) => frame.opacity !== undefined)) continue;
      // The last keyframe is where the animation ends. One without an opacity
      // of its own ends at the element's underlying opacity, which is not the 0
      // being animated from.
      const end = frames[frames.length - 1].opacity;
      if (end === undefined || Number(end) !== 0) return true;
    }
    return false;
  }

  function isHidden(el) {
    const style = viewOf(el).getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return true;
    return style.opacity === "0" && !opacityIsArriving(el);
  }

  function isVisible(el, rect) {
    // Bail only on style-hidden elements. Zero-dimension wrappers are a very
    // common React/Chakra layout idiom (e.g. Suno's create page has an empty
    // class=""  div with width:1336 height:0 between the form and body) — the
    // wrapper itself has no box but its overflowing children render fine. If
    // we returned false here, walkA11y would prune the whole subtree below,
    // hiding the entire form from the snapshot. So: zero-rect is OK as long
    // as we still recurse into children. A LEAF with a zero rect IS hidden;
    // walkA11y handles that case explicitly below.
    if (!rect) return false;
    if (isHidden(el)) return false;
    return true;
  }

  // Viewport test against the TOP window using TOP-VIEWPORT (offset-applied)
  // coordinates — so an element inside a same-origin child frame is judged by
  // where it actually paints on the user's screen, not by the frame's own
  // viewport. `window` is lexically the top frame's window throughout (this
  // closure is injected once into the top frame's isolated world).
  function inViewportAbs(left, top, right, bottom) {
    const vw = window.innerWidth,
      vh = window.innerHeight;
    return right > 0 && bottom > 0 && left < vw && top < vh;
  }

  // Max same-origin iframe nesting we descend, guarding against pathological
  // self-embedding pages. Open shadow roots don't count toward this — they're
  // same-document and can't cycle.
  const MAX_FRAME_DEPTH = 10;

  // Per-`__mcpA11y()` log of every child frame the walk encountered, surfaced on
  // the tree root so the bridge can build a `meta.frames` summary WITHOUT a
  // second round trip or a debugger attach. `descended:false` marks a
  // cross-origin (or too-deep / unloaded) frame whose content the snapshot
  // could not traverse — making the skipped boundary loud (invariant #20).
  let frameLog = [];

  // Stable, non-evicting refs (HELPERS_VERSION 7). A given element keeps the
  // SAME id across every walk via a persistent WeakMap, and a ref resolves for
  // as long as its element stays connected to the DOM — even if a later
  // snapshot dropped it (out of the pruner's cap, scrolled out of viewport, or
  // hidden). The reverse id→element map holds WeakRefs so detached/replaced
  // nodes stay garbage-collectable (this runs inside the user's real browser).
  // Neither structure is reset on __mcpA11y(); a re-rendered element is a new
  // object and correctly earns a fresh id.
  // Text nodes take ids the same way; a ref to one acts on its parent element.
  /** @type {WeakMap<Element | Text, string>} stable node→id identity */
  const elementIds = new WeakMap();
  /** @type {Map<string, WeakRef<Element | Text>>} id→node reverse lookup (self-pruning) */
  const nodeMap = new Map();
  let persistentCounter = 0;

  /** Mint (or reuse) the stable id for an element and refresh its reverse entry. */
  function idFor(el) {
    let id = elementIds.get(el);
    if (id === undefined) {
      id = String(++persistentCounter);
      elementIds.set(el, id);
    }
    nodeMap.set(id, new WeakRef(el));
    return id;
  }

  /**
   * @param {Element} el
   * @param {number} depth
   * @param {{dx:number, dy:number, frameDepth:number}} [offset]
   *   Accumulated top-viewport offset. `getBoundingClientRect` is relative to
   *   the element's OWN document's viewport, so inside a same-origin child frame
   *   we add the frame's content-box origin (in top coords) to lift descendant
   *   rects to top-viewport space. Shadow roots add nothing (same document).
   * @param {{label:Part|null, block:string|undefined}} [text]
   *   The nearest ancestor whose name says its content, and the id of the
   *   nearest block box: text sharing a block is one run of prose, which the
   *   pruner joins.
   */
  function walkA11y(el, depth, offset, text) {
    offset = offset || { dx: 0, dy: 0, frameDepth: 0 };
    const rect = el.getBoundingClientRect();
    if (!isVisible(el, rect)) return leaveOut(el);
    const hasShadow = !!el.shadowRoot; // open shadow root only — closed is null
    const isFrame = el.tagName === "IFRAME" || el.tagName === "FRAME";
    // A truly geometric-zero LEAF is hidden — drop. But a zero-rect element
    // WITH children (or a shadow host / frame) might wrap rendered content;
    // recurse before bailing.
    const zeroRect = rect.width === 0 || rect.height === 0;
    const style = viewOf(el).getComputedStyle(el);
    if (
      zeroRect &&
      el.children.length === 0 &&
      !hasShadow &&
      !isFrame &&
      style.display !== "contents" // no box of its own, but its text has one
    )
      return leaveOut(el);
    const role = roleOf(el);
    const name = role ? nameOf(el) : "";
    const nodeId = idFor(el);
    const inline = style.display === "inline" || style.display === "contents";
    const value = valueOf(el);
    const stamp = watching ? noteText(el) : null;
    const outerFields = fields;
    if (isUnread(el)) {
      leaveOut(el);
      fields = [];
    }
    const field = stamp ? { parts: [], hidden: false } : null;
    if (field) fields = [...fields, field];
    // A field's label never stands for its content, unless the content is what
    // it is named from.
    const own =
      field && el.childElementCount > 0 ? null : saidByName(el, role, name);
    const label = own === null ? null : { said: own, text: name, needed: false };
    if (label) tell(label);
    const inner = {
      label: label ?? (field ? null : text?.label) ?? null,
      block: inline && text?.block ? text.block : nodeId,
    };
    const absLeft = rect.left + offset.dx;
    const absTop = rect.top + offset.dy;
    const node = {
      nodeId,
      role: role || "generic",
      name,
      depth,
      rect: { x: absLeft, y: absTop, w: rect.width, h: rect.height },
      inViewport: inViewportAbs(
        absLeft,
        absTop,
        absLeft + rect.width,
        absTop + rect.height,
      ),
      children: [],
    };
    if (value !== undefined) {
      node.value = value;
      if (holdsText(el)) tell({ text: value, needed: true });
    }
    if (el.matches?.("[disabled]")) node.disabled = true;
    if (el.tagName === "INPUT") {
      const input = /** @type {HTMLInputElement} */ (el);
      if (input.type === "checkbox" || input.type === "radio")
        node.checked = input.checked;
    }
    if (el.getAttribute?.("aria-selected") === "true") node.selected = true;
    const expanded = el.getAttribute?.("aria-expanded");
    if (expanded !== null && expanded !== undefined)
      node.expanded = expanded === "true";
    // Extra flags for the pruner's heuristics: cookie-banner collapse, modal
    // focus, accessibility-hidden filtering, and position-fixed detection
    // (overlay banners almost always carry position:fixed).
    if (el.getAttribute?.("aria-hidden") === "true") node.ariaHidden = true;
    if (el.hasAttribute?.("inert")) node.inert = true;
    // Modal-layer flag (HELPERS_VERSION 13) — carried on the raw tree for
    // bridge-side environment awareness (the pruner doesn't consume it).
    // Three ways a page declares "this layer owns the interaction":
    //   "dialog"     → an open <dialog> element (top layer when showModal())
    //   "ariaModal"  → aria-modal="true" (ARIA-declared modal, e.g. role=dialog overlays)
    //   "fullscreen" → the element holding the Fullscreen API lock
    if (
      el.tagName === "DIALOG" &&
      /** @type {HTMLDialogElement} */ (el).open === true
    ) {
      node.modal = "dialog";
    } else if (el.getAttribute?.("aria-modal") === "true" && !zeroRect) {
      // !zeroRect: SPAs commonly keep a CLOSED aria-modal dialog mounted with
      // zero size — flagging it would produce a permanent phantom "modal
      // active" NOTE. A zero-rect <dialog open>/fullscreen holder can't
      // happen (the browser lays both out), so only ariaModal needs the gate.
      node.modal = "ariaModal";
    } else if (el.ownerDocument?.fullscreenElement === el) {
      node.modal = "fullscreen";
    }
    if (style && style.position && style.position !== "static") {
      node.position = style.position;
    }
    // Active-layer pass: flag an interactive element that is NOT the topmost
    // hit-tested element at its own centre as `occluded`. SPAs that keep a stale
    // previous-slide / under-layer mounted (Articulate Storyline) produce ghost
    // interactives at the same coordinates as the live ones; the flag is a pure
    // FACT — serialized as [occluded], never affecting inclusion or position —
    // so the agent sees which twin is the live one. Hit-test in the
    // element's OWN document with LOCAL coords (pre-offset). Layout is already
    // clean mid-walk (no mutations), so elementFromPoint adds no re-layout cost.
    if (!zeroRect && isInteractive(el)) {
      try {
        const doc = el.ownerDocument;
        const top = doc.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        if (top && top !== el && !el.contains(top) && !top.contains(el))
          node.occluded = true;
      } catch {}
    }

    walkChildren(el, node, depth, offset, inner);
    // Open shadow root: its children render in the host's coordinate space
    // (same document), so the SAME offset applies. Surfaces web components (e.g.
    // UI5 custom elements) that a light-DOM-only walk would never see.
    if (hasShadow) walkChildren(el.shadowRoot, node, depth, offset, inner);
    // Child frame: descend if same-origin (mutates `node` in place — marks a
    // cross-origin boundary as a leaf, or splices the frame document's subtree).
    if (isFrame)
      descendFrame(el, node, depth, offset, absLeft, absTop, role, name);
    fields = outerFields;
    if (field) node.userText = { stamp, text: value ?? textToShow(field) };
    return node;
  }

  /**
   * The fields being walked, outermost first, each with the text a result must
   * print for the agent to have seen all of it (`userText`). Composed from what
   * the walk reports, because that is all a result can print: the page's own
   * `innerText` also has the text of a chip reported by its label, and leaves
   * out text that is folded away.
   * @typedef {{text: string, needed: boolean, said?: string}} Part
   * @type {{parts: Part[], hidden: boolean}[]}
   */
  let fields = [];

  function tell(part) {
    for (const f of fields) f.parts.push(part);
  }

  /** The text to print, or null when some of it is in no walk at all. */
  function textToShow(field) {
    if (field.hidden) return null;
    return field.parts.map((p) => (p.needed ? p.text : "")).join("");
  }

  /** Marked by the page as not content; the pruner skips it too. */
  function isUnread(el) {
    return (
      el.getAttribute?.("aria-hidden") === "true" || !!el.hasAttribute?.("inert")
    );
  }

  // Elements whose text a page never shows as such.
  const NEVER_SHOWN_RE =
    /^(script|style|noscript|template|textarea|option|optgroup|datalist|title|desc|annotation|annotation-xml|rp)$/i;

  /**
   * Leave an element the agent is not shown out of the text around it, noting
   * on the fields it is in when it holds text the user may have typed. What the
   * page itself puts there, such as a placeholder or a code block's copy button,
   * is not editable and holds none.
   */
  function leaveOut(el) {
    if (fields.length && hidesTypedText(el))
      for (const f of fields) f.hidden = true;
    return null;
  }

  function hidesTypedText(el) {
    const within = (sel) => [el, ...(el.querySelectorAll?.(sel) ?? [])];
    return (
      within("input, textarea").some(
        (f) => /^(INPUT|TEXTAREA)$/.test(f.tagName) && holdsText(f) && squash(f.value),
      ) ||
      (!NEVER_SHOWN_RE.test(el.tagName) &&
        within("[contenteditable]").some(
          (e) => e.isContentEditable && squash(e.textContent || ""),
        ))
    );
  }

  // Whitespace seen since the last text node, which the next one must keep:
  // `<b>a</b> <i>b</i>` reads "a b", not "ab".
  let gap = false;

  function walkChildren(parent, node, depth, offset, text) {
    const readsText = !NO_TEXT_TAGS.has(parent.tagName);
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 1) {
        if (child.tagName === "BR") gap = true;
        const sub = walkA11y(child, depth + 1, offset, text);
        if (sub) node.children.push(sub);
      } else if (child.nodeType === 3 && readsText) {
        let name = (child.data || "").replace(/\s+/g, " ");
        if (!name) continue;
        if (name === " ") {
          gap = true;
          continue;
        }
        if (text.label?.said.includes(squash(name))) {
          text.label.needed = true;
          continue;
        }
        if (gap && name[0] !== " ") name = " " + name;
        gap = false;
        tell({ text: name, needed: true });
        // No rect: a badge on the element's own box is enough in a screenshot.
        node.children.push({
          nodeId: idFor(child),
          role: "text",
          name,
          block: text.block,
          depth: depth + 1,
          inViewport: node.inViewport,
          children: [],
        });
      }
    }
  }

  /**
   * Descend a child <iframe>/<frame>. Same-origin → splice the frame document's
   * pruned subtree under `node`, with descendant rects shifted to top-viewport
   * by the frame's content-box origin. Cross-origin (SecurityError on
   * `contentDocument`), too-deep, or unloaded → turn `node` into a single
   * `iframe` leaf flagged `crossOrigin` so the boundary is loud and nameable
   * (Phase 4 adds opt-in cross-origin descent). Every frame is logged for the
   * `meta.frames` summary.
   */
  function descendFrame(el, node, depth, offset, absLeft, absTop, role, name) {
    let url = "";
    try {
      url = el.src || el.getAttribute("src") || "";
    } catch {}
    let doc = null;
    try {
      doc = el.contentDocument; // throws / null for cross-origin
    } catch {
      doc = null;
    }
    const tooDeep = offset.frameDepth >= MAX_FRAME_DEPTH;
    if (!doc || tooDeep) {
      // Cross-origin / unreachable: present a named leaf so the pruner keeps it
      // (named nodes are kept) and the serializer can render a recovery hint.
      // Only override role/name when this node carries no semantics of its own.
      if (!role && !name) {
        node.role = "iframe";
        node.name = url || "cross-origin frame";
      }
      node.crossOrigin = true;
      if (url) node.frameUrl = url;
      frameLog.push({ url, descended: false });
      return;
    }
    frameLog.push({ url, descended: true });
    watchDoc(doc); // a same-origin frame's typing is the user's too
    const body = doc.body;
    if (!body) return;
    const childOffset = {
      // clientLeft/clientTop = the iframe's border widths; the content box
      // origin sits inside the border, so add them to the border-box origin.
      dx: absLeft + (el.clientLeft || 0),
      dy: absTop + (el.clientTop || 0),
      frameDepth: offset.frameDepth + 1,
    };
    const sub = walkA11y(body, depth + 1, childOffset);
    if (sub) node.children.push(sub);
  }

  function findByRef(ref) {
    const wr = nodeMap.get(String(ref));
    if (!wr) return null;
    const el = wr.deref();
    // Liveness gate: a ref resolves only while its element is still attached to
    // the document. A detached (or GC'd) element is genuinely gone — drop the
    // dead entry and report a miss so the bridge surfaces an actionable error.
    if (!el || !el.isConnected) {
      nodeMap.delete(String(ref));
      return null;
    }
    // Text is acted on through the element that holds it.
    if (el.nodeType === 3)
      return el.parentElement || /** @type {any} */ (el.parentNode).host || null;
    return el;
  }

  globalThis.__mcpResolveRef = function (ref) {
    const el = findByRef(ref);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      name: nameOf(el),
      role: roleOf(el),
      tag: el.tagName,
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
    };
  };

  function notifyAction(phase, kind, ref) {
    try {
      globalThis.__mcpIndicator?.onAction?.({ phase, kind, ref });
    } catch {}
  }

  // ─── shared focus (HELPERS_VERSION 15) ────────────────────────────
  //
  // In the engine role the user may be watching a page and typing into it
  // through the host's viewer; their keys go to the page's real focus. Action
  // opts then carry `shared: {viewed}` (absent in the user's own Chrome, where
  // none of this runs). On a viewed page an agent input action never moves
  // where the user's typing goes and never overwrites text they typed:
  //   - user focus = the deep activeElement (open shadow roots, same-origin
  //     frames) when it is editable and is not the agent's virtual focus; a
  //     focused cross-origin frame counts too (its content is opaque here,
  //     and its own document keeps its caret, so focusing the frame back
  //     restores it). Anything else = no user focus = act as before.
  //   - virtual focus = per document, the element the agent's last input
  //     action targeted or left focused; keys without a target go there while
  //     the user's focus is elsewhere.
  //   - synthetic actions save the user's focus and selection, act exactly as
  //     on an unviewed page, and restore them — all in this one synchronous
  //     task, so no user key can land in between.
  //   - trusted actions span several tasks: `shared_begin` saves (and, for a
  //     key, moves focus to the virtual focus), the background dispatches CDP
  //     input, `shared_end` restores. A key the user presses inside that
  //     window can land in the agent's field; that is accepted and documented.
  //   - a page may move focus itself after the restore, from its own later
  //     task (Lexical puts the DOM selection back in its editor when its
  //     update commits): `shared_settled`, run by the background after the
  //     settle, restores once more unless the user pressed a key or pointer
  //     since (their own move stands).
  // Transitions: `viewed` is read once by the background at action start (a
  // view opening mid-action changes nothing for that action); a saved focus is
  // always restored at the end even if the view closed meanwhile (`shared_end`
  // does not look at `viewed`); navigation gives the page a new document and
  // this isolated world with it, so all of this state starts empty.
  //
  // Any text in a field that the agent did not put there may be the user's:
  // they may have typed it before the page was watched, and an editor that
  // handles a paste itself changes with no input event. So a walk stamps each
  // field whose text is new to it, and the node carries the stamp with that
  // text. Only the bridge knows which text it then showed the agent, so a
  // replace names the stamps the agent has seen (`opts.seen`), and is refused
  // (`user_text_unseen`) unless the field still holds the text of one of them.
  // Text typed while a snapshot is on its way is safe: the field has moved on.

  const NON_TEXT_INPUT =
    /^(button|submit|reset|checkbox|radio|file|range|color|image|hidden)$/i;

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
    if (el.tagName === "INPUT") return !NON_TEXT_INPUT.test(el.type || "text");
    return !!el.isContentEditable;
  }

  /** Is `el` a field whose text the user may have typed? */
  function holdsText(el) {
    return isEditable(el) && el.tagName !== "SELECT";
  }

  /** The editing host of a node inside a contenteditable (else the element). */
  function editingHost(el) {
    // A field inside an editor holds its own text and focus, though the browser
    // calls it editable too.
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return el;
    let cur = el;
    while (cur && cur.isContentEditable) {
      const parent = cur.parentElement;
      // A page in design mode reports <html> editable too; no walk visits it.
      if (!parent || !parent.isContentEditable || cur.tagName === "BODY")
        return cur;
      cur = parent;
    }
    return el;
  }

  /**
   * The focused element, through open shadow roots and same-origin frames.
   * `opaque` = focus is inside a cross-origin frame (the frame element).
   */
  function deepActive(doc) {
    let el = doc.activeElement;
    for (let i = 0; el && i < 32; i++) {
      const inner = el.shadowRoot && el.shadowRoot.activeElement;
      if (inner) {
        el = inner;
        continue;
      }
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        let cd = null;
        try {
          cd = el.contentDocument;
        } catch {}
        if (!cd) return { el, opaque: true };
        watchDoc(cd);
        const a = cd.activeElement;
        // A body is a focus of its own only where it is itself an editor.
        if (!a || a === cd.documentElement || (a === cd.body && !a.isContentEditable))
          return { el: null };
        el = a;
        continue;
      }
      break;
    }
    return { el };
  }

  const virtualFocus = new WeakMap(); // Document → WeakRef<Element>
  let lastVirtual = null; // WeakRef<Element>: the most recent, for keys

  function live(ref) {
    const el = ref && ref.deref();
    return el && el.isConnected ? el : null;
  }

  function setVirtual(el) {
    const doc = el && el.ownerDocument;
    if (!doc || el === doc.documentElement) return;
    if (el === doc.body && !el.isContentEditable) return;
    const ref = new WeakRef(el);
    virtualFocus.set(doc, ref);
    lastVirtual = ref;
  }

  /** The user's focus on this page now, or null (see the block comment). */
  function userFocus() {
    // A child frame's own realm: its activeElement means something only
    // while the frame holds the page's focus.
    if (window.top !== window) {
      try {
        if (!document.hasFocus()) return null;
      } catch {}
    }
    const { el, opaque } = deepActive(document);
    if (!el) return null;
    if (opaque) return { el, opaque: true };
    if (!isEditable(el)) return null;
    const host = editingHost(el);
    if (host === live(virtualFocus.get(host.ownerDocument))) return null;
    return { el: host, opaque: false };
  }

  function saveFocus(uf) {
    const el = uf.el;
    const s = { el, opaque: uf.opaque };
    if (uf.opaque) return s;
    if (typeof el.value === "string" && el.tagName !== "SELECT") {
      try {
        s.start = el.selectionStart;
        s.end = el.selectionEnd;
        s.dir = el.selectionDirection;
      } catch {} // input types without a selection (email, number)
    } else if (el.isContentEditable) {
      try {
        const sel = el.ownerDocument.defaultView.getSelection();
        if (sel && sel.rangeCount) s.range = sel.getRangeAt(0).cloneRange();
      } catch {}
    }
    return s;
  }

  // The last restore, for `shared_settled`: {saved, gen} with gen the
  // userEventGen at the time.
  let lastRestore = null;
  let userEventGen = 0; // advanced by each trusted user pointer/key event

  function restoreFocus(s) {
    if (!s || !s.el || !s.el.isConnected) return;
    lastRestore = { saved: s, gen: userEventGen };
    try {
      s.el.focus({ preventScroll: true });
    } catch {
      return;
    }
    if (s.start != null) {
      try {
        s.el.setSelectionRange(s.start, s.end, s.dir || "none");
      } catch {}
    } else if (s.range) {
      try {
        const sel = s.el.ownerDocument.defaultView.getSelection();
        sel.removeAllRanges();
        sel.addRange(s.range);
      } catch {}
    }
  }

  /**
   * What is known of the text in each field. `stamp` null: the agent wrote it.
   * `text` null: the user has changed it since it was last read. The text stays
   * on the page; a hash of it would take a password's out.
   * @type {WeakMap<Element, {stamp: string|null, text: string|null}>}
   */
  const known = new WeakMap();
  let stamps = 0;
  // Counts restart with each document, so a stamp names its document too.
  const stampPrefix = Math.random().toString(36).slice(2);
  const newStamp = () => `${stampPrefix}:${++stamps}`;
  const watchedDocs = new WeakSet();
  let watching = false;
  let syncActing = 0; // > 0 while an agent action runs synchronously
  let agentTarget = null; // the field a multi-task trusted action types into
  let pending = null; // {saved}: the user's focus a trusted action will restore
  let beganOn = null; // the focused element when the trusted action began
  // Between shared_begin and shared_end of ANY engine-role trusted action
  // (viewed or not): trusted pointer/key events then are the agent's CDP input.
  let inBracket = false;

  function onUserInput(e) {
    if (!e.isTrusted || syncActing) return;
    let node = (e.composedPath && e.composedPath()[0]) || e.target;
    if (node && node.nodeType !== 1) node = node.parentElement;
    if (!node) return;
    const el = editingHost(node);
    // The agent's own trusted insert, between shared_begin and shared_end.
    if (
      agentTarget &&
      (el === agentTarget || agentTarget.contains(el) || el.contains(agentTarget))
    )
      return;
    known.set(el, { stamp: newStamp(), text: null });
  }

  // The user taking a field ends the agent's claim on it. A trusted pointer
  // or key event outside an agent action (not mid-call, not inside a trusted
  // bracket) is the user's: one that lands in the virtual focus (they clicked
  // or typed into the agent's field), or a Tab (which may move their focus
  // into it), clears that document's virtual focus, so the field counts as
  // the user's again. Focus events are not used: an el.focus() is trusted too.
  function onUserPointerOrKey(e) {
    if (!e.isTrusted || syncActing || inBracket) return;
    userEventGen++;
    let node = (e.composedPath && e.composedPath()[0]) || e.target;
    if (node && node.nodeType !== 1) node = node.parentElement;
    const doc = node && node.ownerDocument;
    if (!doc) return;
    const v = live(virtualFocus.get(doc));
    if (!v) return;
    if (e.type === "keydown" && e.key === "Tab") return clearVirtual(doc);
    if (v === node || v.contains(node)) clearVirtual(doc);
  }

  function clearVirtual(doc) {
    virtualFocus.delete(doc);
    const last = live(lastVirtual);
    if (!last || last.ownerDocument === doc) lastVirtual = null;
  }

  function watchDoc(doc) {
    if (!watching || !doc || watchedDocs.has(doc)) return;
    watchedDocs.add(doc);
    try {
      doc.addEventListener("beforeinput", onUserInput, true);
      doc.addEventListener("input", onUserInput, true);
      doc.addEventListener("pointerdown", onUserPointerOrKey, true);
      doc.addEventListener("keydown", onUserPointerOrKey, true);
    } catch {}
  }

  function startWatching() {
    watching = true;
    watchDoc(document);
  }

  function readText(el) {
    return typeof el.value === "string" ? el.value : el.textContent || "";
  }

  /** All the text replacing a field would lose: fields inside an editor too. */
  function allText(el) {
    const text = readText(el);
    if (typeof el.value === "string") return text;
    const inner = Array.from(el.querySelectorAll?.("input, textarea") ?? []);
    return [text, ...inner.map((f) => f.value)].join("\0");
  }

  /** The stamp of the text a field holds now, for a walk to report; else null. */
  function noteText(el) {
    if (!holdsText(el) || editingHost(el) !== el) return null;
    const text = allText(el);
    let k = known.get(el);
    if (k ? k.text !== text : text.trim()) {
      // An emptied field the user never typed in holds nothing of theirs.
      const stamp = k?.stamp || text.trim() ? newStamp() : null;
      known.set(el, (k = { stamp, text }));
    }
    return k ? k.stamp : null;
  }

  /** May the field `host` hold user text the agent was not shown? */
  function holdsUnseenText(host, seen) {
    if (!holdsText(host)) return false;
    const text = allText(host);
    const k = known.get(host);
    if (!k?.stamp && !text.trim()) return false;
    return !k || k.text !== text || (!!k.stamp && !seen?.includes(k.stamp));
  }

  /** After the agent replaced a field's text: what it wrote is not the user's. */
  function noteOwnText(el, written) {
    const host = editingHost(el);
    const text = allText(host);
    if (squash(text) === squash(written)) known.set(host, { stamp: null, text });
  }

  /**
   * Focus the field to type into. Part of an editor takes no focus of its own:
   * focusing it would leave the user's field focused, for the text to land in.
   */
  function focusField(el) {
    editingHost(el).focus?.();
  }

  /** Does typing now reach `el`? */
  function hasFocus(el) {
    const now = deepActive(document).el;
    return !!now && editingHost(now) === editingHost(el);
  }

  /**
   * Select all of `el` in its own document, or put the caret at its end. False
   * when the selection is anything else, for what is typed next replaces it.
   */
  function selectIn(el, toEnd) {
    try {
      const doc = el.ownerDocument;
      const sel = doc.defaultView.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      if (toEnd) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      const now = sel.getRangeAt(0);
      return (
        el.contains(now.startContainer) &&
        el.contains(now.endContainer) &&
        (!toEnd || now.collapsed)
      );
    } catch {
      return false;
    }
  }

  /**
   * Focus the field a shared page's type goes to, and refuse a replace if that
   * brought in text it did not hold before, as a page restoring a draft does.
   * Even where that text goes again with the focus: a date's mask does so too,
   * but nothing tells the two apart.
   */
  function takeField(el, saved, opts) {
    const host = editingHost(el);
    const before = allText(host);
    focusField(el);
    setVirtual(host);
    if (opts.append || !addsText(before, allText(host)) || !holdsUnseenText(host, opts.seen))
      return null;
    restoreFocus(saved);
    return { refuse: "user_text_unseen", ref: idFor(host) };
  }

  /** Is there text in `now` that was not in `before`? */
  function addsText(before, now) {
    const was = squash(before);
    const is = squash(now);
    // An amount often loses its separators while it is edited.
    return !was.includes(is) && !was.replace(/,/g, "").includes(is);
  }

  /** A refusal for typing into `el`, given the user's focus `uf`, or null. */
  function typingRefusal(el, uf, opts) {
    const host = editingHost(el);
    // Replacing an editor would remove a field in it that the user is in.
    if (uf && !uf.opaque && (uf.el === host || (!opts.append && el.contains(uf.el))))
      return { refuse: "user_typing_here" };
    if (!opts.append && holdsUnseenText(host, opts.seen))
      return { refuse: "user_text_unseen", ref: idFor(host) };
    return null;
  }

  /**
   * After the settle of an action that restored the user's focus: if the
   * page has since moved focus off it by itself (no user pointer or key in
   * between), put it back once more.
   */
  function actSharedSettled() {
    const r = lastRestore;
    lastRestore = null;
    if (!r || r.gen !== userEventGen || !r.saved.el.isConnected) return { reRestored: false };
    if (deepActive(document).el === r.saved.el) return { reRestored: false };
    restoreFocus(r.saved);
    lastRestore = null;
    return { reRestored: true };
  }

  /**
   * Run a synchronous action that does not itself focus a target (click,
   * select, drag, drop, upload, clipboard read): the user's focus is put
   * back if the action — or a handler it triggered synchronously — moved it.
   */
  function around(opts, fn) {
    const shared = opts && opts.shared;
    if (!shared) return fn();
    startWatching();
    const uf = shared.viewed ? userFocus() : null;
    const saved = uf ? saveFocus(uf) : null;
    const before = deepActive(document).el;
    syncActing++;
    try {
      return fn();
    } finally {
      syncActing--;
      // Only a focus the action moved is the agent's (never a field the user
      // left focused, which would then stop counting as theirs).
      const now = deepActive(document).el;
      if (now && now !== before) setVirtual(now);
      if (saved && now !== saved.el) restoreFocus(saved);
    }
  }

  // The clipboard read runs in its own injected function; it borrows this.
  globalThis.__mcpShared = { around };

  globalThis.__mcpA11y = function (opts) {
    if (opts && opts.shared) startWatching();
    // Refs are stable + non-evicting: do NOT reset nodeMap/counter here, or an
    // element would renumber every snapshot and refs from a prior snapshot
    // would stop resolving. Bound the reverse map's growth on long-lived SPAs
    // by sweeping dead WeakRefs — but only past a threshold so the common case
    // pays nothing. (Lazy pruning in findByRef covers refs the agent re-probes;
    // this sweep reclaims the rest.)
    if (nodeMap.size > 5000) {
      for (const [id, wr] of nodeMap) {
        const el = wr.deref();
        if (!el || !el.isConnected) nodeMap.delete(id);
      }
    }
    // Reset the per-walk frame log; walkA11y/descendFrame append to it as the
    // tree is built across same-origin frames and cross-origin boundaries.
    frameLog = [];
    fields = [];
    const root = /** @type {any} */ (
      walkA11y(document.body, 0) || {
        role: "WebArea",
        name: document.title,
        depth: 0,
        children: [],
        inViewport: true,
      }
    );
    root.role = "WebArea";
    root.name = document.title;
    // A frame that is one editor: its body is the field (background.js).
    if (document.body.isContentEditable) root.editor = true;
    // Surface the frame summary so the bridge can build `meta.frames` (which
    // child frames exist and whether each was descended) with no extra hop.
    if (frameLog.length) root.frames = frameLog;
    // Surface CSS viewport so the annotation hop can scale CSS-pixel rects to
    // canvas-pixel coordinates via `imgW / cssViewport.w` (and the matching
    // `imgH / cssViewport.h`) — independent of DPR and resize history. DPR
    // bakes into both the captured bitmap and the CSS viewport identically,
    // so it drops out of the scale formula whichever hop did the resize.
    root.cssViewport = { w: window.innerWidth, h: window.innerHeight };
    return root;
  };

  function dispatchMouse(el, type, opts = {}) {
    const rect = el.getBoundingClientRect();
    const ev = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: opts.button === "right" ? 2 : opts.button === "middle" ? 1 : 0,
      ctrlKey: !!opts.modifiers?.includes("Control"),
      shiftKey: !!opts.modifiers?.includes("Shift"),
      altKey: !!opts.modifiers?.includes("Alt"),
      metaKey: !!opts.modifiers?.includes("Meta"),
    });
    el.dispatchEvent(ev);
  }

  function actClick(opts) {
    const el = findByRef(opts.ref);
    if (!el) return { error: `ref ${opts.ref} not found` };
    const count = opts.clickCount || 1;
    for (let i = 0; i < count; i++) {
      dispatchMouse(el, "mousedown", opts);
      dispatchMouse(el, "mouseup", opts);
      dispatchMouse(el, "click", opts);
    }
    if (count === 2) dispatchMouse(el, "dblclick", opts);
    if (opts.button === "right") dispatchMouse(el, "contextmenu", opts);
    return { clicked: opts.ref };
  }

  /**
   * The typable element for a ref: the ref itself, or — when the ref points
   * at a wrapper — its first typable descendant (contenteditable, <input>,
   * <textarea>). Common on framework-built editors where the snapshot's
   * nearest interactive node is an outer container.
   */
  function typeTarget(opts) {
    const raw = findByRef(opts.ref);
    if (!raw) return { error: `ref ${opts.ref} not found` };
    let el =
      /** @type {HTMLElement & { value?: string; select?: () => void; setSelectionRange?: (start: number, end: number) => void }} */ (
        raw
      );
    if (
      !el.isContentEditable &&
      !("value" in el && typeof el.value === "string")
    ) {
      const inner = el.querySelector?.(
        '[contenteditable="true"], [contenteditable=""], textarea, input:not([type=button]):not([type=submit]):not([type=reset]):not([type=checkbox]):not([type=radio])',
      );
      if (inner)
        el =
          /** @type {HTMLElement & { value?: string; select?: () => void; setSelectionRange?: (start: number, end: number) => void }} */ (
            inner
          );
    }
    const hasValue = "value" in el && typeof el.value === "string";
    const editable = el.isContentEditable;
    if (!hasValue && !editable)
      return {
        error: `ref ${opts.ref} is not a text input (and no editable descendant)`,
      };
    return { el, hasValue, editable };
  }

  function actType(opts) {
    const t = typeTarget(opts);
    if (t.error) return t;
    const { el, hasValue } = t;
    // Shared page (see "shared focus"): refuse, or save the user's focus to
    // put back once this synchronous task has typed exactly as it would on
    // an unviewed page.
    const shared = opts.shared;
    let saved = null;
    let before;
    if (shared) {
      startWatching();
      const uf = shared.viewed ? userFocus() : null;
      const refusal = typingRefusal(el, uf, opts);
      if (refusal) return refusal;
      before = readText(el);
      if (uf) saved = saveFocus(uf);
    }
    const refusal = shared ? takeField(el, saved, opts) : focusField(el);
    if (refusal) return refusal;
    if (!opts.append) {
      if (hasValue) el.value = "";
      // Part of an editor is typed over instead: emptied first, the browser
      // drops the paragraph and puts the text outside it.
      else if (el === editingHost(el)) el.textContent = "";
    }
    if (hasValue) {
      el.value = (opts.append ? el.value : "") + opts.text;
    } else {
      // The caret is placed outright: focusing an editor (Lexical) puts its own
      // remembered selection back, which may be anywhere in the text.
      const placed = selectIn(el, opts.append);
      // For contenteditable, use insertText execCommand when available so frameworks (React, Lexical)
      // see real beforeinput/input events with proper InputEvent.data. Falls back to textContent.
      // It types over whatever is selected where its document's focus is, so
      // only once both are here.
      const ok =
        placed &&
        hasFocus(el) &&
        el.ownerDocument.execCommand?.("insertText", false, opts.text);
      // An append only adds: what the editor holds may include whole fields.
      if (!ok && opts.append) el.append(opts.text);
      else if (!ok) el.textContent = opts.text;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    const out = /** @type {any} */ ({ typed: opts.text });
    if (shared && (!opts.append || !before.trim())) noteOwnText(el, opts.text);
    if (saved) {
      restoreFocus(saved);
      // The background re-reads the field after the settle: a page that
      // ignored text typed while the focus went back must not read as success.
      out.shared = { restored: true, before };
    }
    return out;
  }

  // Focus a ref's editable target (walking into an inner editable, like actType)
  // and position the selection for a subsequent TRUSTED insert dispatched from
  // the background via CDP Input.insertText. This is the prep step for
  // browser_type's trusted path: a synthetic execCommand/value-set never reaches
  // the internal model of a controlled contenteditable (DraftJS, Slate), so its
  // send affordances never arm — only a real browser input event does. Here we
  // only focus + select; the background fires the trusted insertText that
  // replaces the selection (clear when !append) or appends at the caret.
  // On a shared page this is also the trusted type's `shared_begin`: the
  // user's focus is saved for `shared_end` to restore.
  function actFocusRef(opts) {
    const t = typeTarget(opts);
    if (t.error) return t;
    const { el, hasValue, editable } = t;
    const shared = opts.shared;
    let before;
    if (shared) {
      startWatching();
      pending = null;
      inBracket = true; // shared_end, which always follows, closes it
      beganOn = deepActive(document).el;
      const uf = shared.viewed ? userFocus() : null;
      const refusal = typingRefusal(el, uf, opts);
      if (refusal) return refusal;
      before = readText(el);
      if (uf) pending = { saved: saveFocus(uf) };
      agentTarget = el; // its trusted input is the agent's, not the user's
    }
    const refusal = shared ? takeField(el, pending?.saved, opts) : focusField(el);
    if (refusal) return refusal;
    // The insert that follows goes to whatever is focused and selected, so
    // anything short of this field, selected as asked, has to stop here.
    if (!hasFocus(el))
      return {
        error: `ref ${opts.ref} did not take focus, so nothing was typed. It may be disabled, or the page moved focus to another field: take a snapshot to see where to type.`,
      };
    if (!hasValue) {
      if (!selectIn(el, opts.append))
        return {
          error: `the page would not let the cursor be placed in ref ${opts.ref}, so nothing was typed. Try again without trusted.`,
        };
    } else if (!opts.append) el.select?.();
    else {
      try {
        el.setSelectionRange?.(el.value.length, el.value.length);
      } catch {
        // Email and number fields have no caret to place.
        return {
          error: `trusted typing cannot append to ref ${opts.ref}, a field of type "${el.type}", so nothing was typed. Append without trusted, or type the whole value with append:false.`,
        };
      }
    }
    const out = /** @type {any} */ ({ focused: true, editable, hasValue });
    if (shared) out.shared = { saved: !!pending, before };
    return out;
  }

  /**
   * Before a trusted action (CDP key, click, stroke) on a shared page: save
   * the user's focus for `shared_end`. A key (`opts.key`) has no target of
   * its own, so focus moves to the agent's virtual focus — or off the user's
   * field when there is none — and the key never lands in the user's field.
   */
  function actSharedBegin(opts) {
    startWatching();
    pending = null;
    agentTarget = null;
    // Every engine-role trusted action is bracketed, viewed or not; unviewed,
    // this saves nothing and only marks the agent as acting.
    inBracket = true;
    beganOn = deepActive(document).el;
    const uf = opts.shared && opts.shared.viewed ? userFocus() : null;
    if (!uf) return { saved: false };
    pending = { saved: saveFocus(uf) };
    if (opts.key) {
      const v = live(lastVirtual);
      agentTarget = v;
      try {
        if (v) v.focus({ preventScroll: true });
        else uf.el.blur();
      } catch {}
    }
    return { saved: true };
  }

  /**
   * After a trusted action: note where the agent left focus (its virtual
   * focus) and put the user's focus back. Always restores a saved focus,
   * whether or not the page is still viewed.
   */
  function actSharedEnd() {
    // A type refused before it began: whatever is focused is still the user's.
    if (!inBracket) return { restored: false };
    const p = pending;
    const began = beganOn;
    pending = null;
    agentTarget = null;
    beganOn = null;
    inBracket = false;
    // Where the action left focus is the agent's: compared with where it
    // began, so a field the user left focused never becomes the agent's.
    const now = deepActive(document).el;
    if (now && now !== began && (!p || now !== p.saved.el)) setVirtual(now);
    if (!p) return { restored: false };
    restoreFocus(p.saved);
    return { restored: true };
  }

  /** Is there a user focus on this page now (for refusals the bridge routes)? */
  function actUserFocus() {
    return { present: !!userFocus() };
  }

  /** The text a ref's typable target holds now (the shared-page re-read). */
  function actReadText(opts) {
    const t = typeTarget(opts);
    if (t.error) return t;
    return { text: readText(t.el) };
  }

  function actSelectOption(opts) {
    const el = findByRef(opts.ref);
    if (!(el instanceof HTMLSelectElement))
      return { error: `ref ${opts.ref} is not a <select>` };
    // The user's focused <select> is the field they are using.
    if (opts.shared && opts.shared.viewed && userFocus()?.el === el)
      return { refuse: "user_typing_here" };
    const match = Array.from(el.options).find(
      (o) => o.value === opts.value || o.text === opts.value,
    );
    if (!match) return { error: `no option matched ${opts.value}` };
    el.value = match.value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { selected: match.value };
  }

  function actHover(opts) {
    const el = findByRef(opts.ref);
    if (!el) return { error: `ref ${opts.ref} not found` };
    dispatchMouse(el, "mouseover");
    dispatchMouse(el, "mouseenter");
    dispatchMouse(el, "mousemove");
    return { hovered: opts.ref };
  }

  function actScroll(opts) {
    const el = opts.ref ? findByRef(opts.ref) : null;
    const target = el || document.scrollingElement || document.body;
    target.scrollBy({
      left: opts.deltaX || 0,
      top: opts.deltaY || 400,
      behavior: "instant",
    });
    return { scrolled: { x: opts.deltaX || 0, y: opts.deltaY || 400 } };
  }

  function actPressKey(opts) {
    const key = opts.key;
    const init = {
      bubbles: true,
      cancelable: true,
      key,
      code: key,
      ctrlKey: !!opts.modifiers?.includes("Control"),
      shiftKey: !!opts.modifiers?.includes("Shift"),
      altKey: !!opts.modifiers?.includes("Alt"),
      metaKey: !!opts.modifiers?.includes("Meta"),
    };
    let target = document.activeElement || document.body;
    // Shared page with the user's focus in a field: the key goes to the
    // agent's virtual focus (or the page body), never to the user's field.
    // Synthetic key events move no focus, so nothing needs restoring.
    if (opts.shared) {
      startWatching();
      if (opts.shared.viewed && userFocus())
        target = live(lastVirtual) || document.body;
    }
    target.dispatchEvent(new KeyboardEvent("keydown", init));
    target.dispatchEvent(new KeyboardEvent("keyup", init));
    return { pressed: key };
  }

  async function actWaitFor(opts) {
    const startedAt = Date.now();
    const deadline = startedAt + (opts.timeout || 10_000);
    const pollMs = opts.pollIntervalMs ?? 100;
    if (opts.selector) {
      // Sync-first check: if the element is already in the DOM at call time,
      // return immediately. Without this, the poll loop sleeps 100ms before
      // ever looking — which makes wait_for race with helper re-injection and
      // miss already-present elements (root cause of Issue #8).
      if (document.querySelector(opts.selector))
        return { met: true, found: opts.selector, elapsedMs: 0 };
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        if (document.querySelector(opts.selector))
          return {
            met: true,
            found: opts.selector,
            elapsedMs: Date.now() - startedAt,
          };
      }
      return {
        met: false,
        error: `selector ${opts.selector} not found within timeout`,
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (opts.condition) {
      // Helper-contract completeness: an in-page caller invoking
      // __mcpAct("wait_for", {condition}) directly still works. The
      // bridge's normal path NEVER reaches here — background.js::dispatchInner
      // intercepts condition mode and routes through chrome.debugger
      // Runtime.evaluate, which bypasses strict-CSP sites' unsafe-eval
      // rejection of `new Function(...)`.
      let lastValue;
      let lastError;
      const evalOnce = () => {
        try {
          // eslint-disable-next-line no-new-func
          const fn = new Function(
            `return (function(){ return (${opts.condition}); })();`,
          );
          const v = fn();
          lastValue = v;
          return v;
        } catch (e) {
          lastError = e && e.message ? e.message : String(e);
          return undefined;
        }
      };
      const v0 = evalOnce();
      if (v0) {
        return { met: true, value: v0, elapsedMs: 0 };
      }
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        const v = evalOnce();
        if (v) {
          return { met: true, value: v, elapsedMs: Date.now() - startedAt };
        }
      }
      return {
        met: false,
        value: lastValue,
        error: lastError
          ? `predicate threw: ${lastError}`
          : `predicate did not become truthy within timeout`,
        elapsedMs: Date.now() - startedAt,
      };
    }
    await new Promise((r) => setTimeout(r, opts.timeout || 100));
    return {
      met: true,
      waited: opts.timeout,
      elapsedMs: Date.now() - startedAt,
    };
  }

  function actUpload(opts) {
    // Two targeting modes: a snapshot `ref`, or a CSS `selector` resolved in
    // place (for hidden or portal-mounted inputs that never receive a ref).
    // The selector element is never moved — relocating it detaches it from the
    // host UI's event wiring and stalls the flow.
    let el;
    if (opts.selector) {
      el = document.querySelector(opts.selector);
      if (!el) return { error: `selector ${opts.selector} matched no element` };
    } else {
      const raw = findByRef(opts.ref);
      if (!raw) return { error: `ref ${opts.ref} not found` };
      el = raw;
    }
    if (!(el instanceof HTMLInputElement) || el.type !== "file") {
      const inner = el.querySelector?.('input[type="file"]');
      if (inner) el = inner;
    }
    if (!(el instanceof HTMLInputElement) || el.type !== "file")
      return {
        error: `${opts.selector ? `selector ${opts.selector}` : `ref ${opts.ref}`} is not a file input`,
      };
    const dt = new DataTransfer();
    for (const f of opts.files) {
      const bin = atob(f.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
    }
    el.files = dt.files;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { uploaded: opts.files.map((f) => f.name), ref: opts.ref };
  }

  // ─── drag & drop (HELPERS_VERSION 8) ──────────────────────────────
  //
  // Two synthetic-event families, all page-side (no CDP Input.*, no window
  // raise): the HTML5 DnD-API sequence (dragstart→dragover→drop with a shared
  // DataTransfer) drives `draggable="true"` sources and is the only way to
  // synthesize a FILE drop; the pointer sequence (mousedown→mousemove→mouseup
  // with PointerEvents) drives pointer-based DnD libraries (SortableJS
  // fallback, react-beautiful-dnd, kanban boards). isTrusted is false on
  // synthetic events — a minority of libraries that gate on it won't react.

  function centerOf(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function clampToViewport(x, y) {
    return {
      x: Math.max(0, Math.min(Math.round(x), window.innerWidth - 1)),
      y: Math.max(0, Math.min(Math.round(y), window.innerHeight - 1)),
    };
  }

  function mouseInit(x, y, opts = {}) {
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: opts.button ?? 0,
      buttons: opts.buttons ?? 0,
    };
  }

  function fireMouse(el, type, x, y, opts = {}) {
    el.dispatchEvent(new MouseEvent(type, mouseInit(x, y, opts)));
  }

  function firePointer(el, type, x, y, opts = {}) {
    // Some pointer-based DnD libs listen for PointerEvent specifically; the
    // paired MouseEvent (fired alongside) carries the drag for the rest.
    const Ctor = window.PointerEvent;
    if (!Ctor) return;
    el.dispatchEvent(
      new Ctor(type, {
        ...mouseInit(x, y, opts),
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        width: 1,
        height: 1,
        pressure: opts.pressure ?? 0,
      }),
    );
  }

  function fireDrag(el, type, dataTransfer, x, y) {
    // A real DragEvent carrying a DataTransfer drives HTML5 DnD-API listeners.
    let ev;
    try {
      ev = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: x,
        clientY: y,
        screenX: x,
        screenY: y,
        dataTransfer,
      });
    } catch {
      // Some engines reject a dataTransfer init on DragEvent — fall back to a
      // MouseEvent with the dataTransfer pinned on as an own property.
      ev = new MouseEvent(type, mouseInit(x, y));
      try {
        Object.defineProperty(ev, "dataTransfer", { value: dataTransfer });
      } catch {}
    }
    el.dispatchEvent(ev);
  }

  function actDrag(opts) {
    const src = findByRef(opts.ref);
    if (!src) return { error: `ref ${opts.ref} not found` };
    const tgt = findByRef(opts.targetRef);
    if (!tgt) return { error: `target ref ${opts.targetRef} not found` };
    const mechanism =
      opts.mechanism && opts.mechanism !== "auto"
        ? opts.mechanism
        : /** @type {HTMLElement} */ (src).draggable === true ||
            src.getAttribute?.("draggable") === "true"
          ? "native"
          : "pointer";
    const s = centerOf(src);
    const t = centerOf(tgt);
    if (mechanism === "native") {
      const dt = new DataTransfer();
      fireMouse(src, "mousedown", s.x, s.y, { buttons: 1 });
      fireDrag(src, "dragstart", dt, s.x, s.y);
      fireDrag(tgt, "dragenter", dt, t.x, t.y);
      fireDrag(tgt, "dragover", dt, t.x, t.y);
      fireDrag(tgt, "drop", dt, t.x, t.y);
      fireDrag(src, "dragend", dt, t.x, t.y);
      fireMouse(src, "mouseup", t.x, t.y, { buttons: 0 });
    } else {
      // Press on the source, step toward the target dispatching on the element
      // under each interpolated point (so libs tracking elementFromPoint see
      // the transit), release on the target.
      firePointer(src, "pointerdown", s.x, s.y, { buttons: 1, pressure: 0.5 });
      fireMouse(src, "mousedown", s.x, s.y, { buttons: 1 });
      const steps = 8;
      for (let i = 1; i <= steps; i++) {
        const x = s.x + ((t.x - s.x) * i) / steps;
        const y = s.y + ((t.y - s.y) * i) / steps;
        const cp = clampToViewport(x, y);
        const under = document.elementFromPoint(cp.x, cp.y) || tgt;
        firePointer(under, "pointermove", x, y, { buttons: 1, pressure: 0.5 });
        fireMouse(under, "mousemove", x, y, { buttons: 1 });
      }
      firePointer(tgt, "pointerup", t.x, t.y, { buttons: 0 });
      fireMouse(tgt, "mouseup", t.x, t.y, { buttons: 0 });
    }
    return { dragged: opts.ref, to: opts.targetRef, mechanism };
  }

  function actDrop(opts) {
    const tgt = findByRef(opts.ref);
    if (!tgt) return { error: `ref ${opts.ref} not found` };
    const dt = new DataTransfer();
    for (const f of opts.files || []) {
      const bin = atob(f.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
    }
    const t = centerOf(tgt);
    fireDrag(tgt, "dragenter", dt, t.x, t.y);
    fireDrag(tgt, "dragover", dt, t.x, t.y);
    fireDrag(tgt, "drop", dt, t.x, t.y);
    return { dropped: (opts.files || []).map((f) => f.name), ref: opts.ref };
  }

  function runAct(kind, opts) {
    switch (kind) {
      // Actions that focus nothing themselves: on a shared page the user's
      // focus is put back if they (or a handler they ran) moved it.
      case "click":
        return around(opts, () => actClick(opts));
      case "type":
        return actType(opts);
      case "focus_ref":
        return actFocusRef(opts);
      case "select_option":
        return around(opts, () => actSelectOption(opts));
      case "hover":
        return actHover(opts);
      case "scroll":
        return actScroll(opts);
      case "press_key":
        return actPressKey(opts);
      case "wait_for":
        return actWaitFor(opts);
      case "upload":
        return around(opts, () => actUpload(opts));
      case "drag":
        return around(opts, () => actDrag(opts));
      case "drop":
        return around(opts, () => actDrop(opts));
      case "shared_begin":
        return actSharedBegin(opts);
      case "shared_end":
        return actSharedEnd();
      case "shared_settled":
        return actSharedSettled();
      case "user_focus":
        return actUserFocus();
      case "read_text":
        return actReadText(opts);
      default:
        return { error: `unknown act kind: ${kind}` };
    }
  }

  globalThis.__mcpAct = function (kind, opts) {
    notifyAction("start", kind, opts?.ref);
    // Input events this synchronous call causes are the agent's, never the
    // user's typing (the trusted ones of execCommand included).
    syncActing++;
    let out;
    try {
      out = /** @type {any} */ (runAct(kind, opts));
    } finally {
      syncActing--;
    }
    if (out && typeof out.then === "function") {
      return out.then((r) => {
        notifyAction("end", kind, opts?.ref);
        return r;
      });
    }
    notifyAction("end", kind, opts?.ref);
    return out;
  };
})();
