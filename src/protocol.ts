/**
 * Wire protocol shared by daemon, bridges, and the extension.
 *
 * Three message hops:
 *   bridge ↔ daemon   — JSON-line over loopback TCP. Bridges are MCP clients.
 *   daemon ↔ extension — JSON over WebSocket. The user's Chrome dials :9223
 *                        (one socket, `browser=chrome`); each host-run engine
 *                        browser dials the engine relay port (default :9224)
 *                        as `?browser=engine:<hostBrowserId>`. One socket per browser.
 *
 * The daemon is the single source of truth for tab leases and routes
 * commands from bridges to the extension, and events back.
 */

export type TabId = number;

export type DistributiveOmit<T, K extends keyof any> = T extends any
  ? Omit<T, K>
  : never;

export interface Lease {
  tabId: TabId;
  sessionId: string;
  agentLabel?: string;
  claimedAt: number;
  reason?: string;
}

export interface TabInfo {
  id: TabId;
  url: string;
  title: string;
  windowId: number;
  active: boolean;
  /** True when this tab lives in an incognito window. */
  incognito?: boolean;
  /**
   * Which browser the tab lives in: "chrome" (the user's own Chrome) or
   * "engine" (a browser run by the host application that embeds this server). Stamped by the daemon.
   */
  browser?: BrowserKind;
  leasedBy?: { sessionId: string; agentLabel?: string; since: number };
}

/**
 * Settle protocol — when an action command (click/type/scroll/...) lands in the
 * page, the extension installs a brief observer and resolves only once the page
 * has shown a signal of having processed the action, OR a timeout elapses. This
 * is what stops the Suno-class "click returned but nothing visibly happened →
 * agent re-fires it → double-submit" failure mode.
 *
 *  - dom     → resolve on first MutationObserver callback on document.body
 *  - network → resolve on first webRequest fired from the tab
 *  - selector → resolve when the named CSS selector matches
 *  - none    → no settle wait; resolve immediately
 */
export interface SettleOptions {
  mode: "dom" | "network" | "selector" | "none";
  timeout?: number;
  selector?: string;
}

/** Reported back to the agent so it knows what triggered the action to settle. */
export type SettleResult =
  | { via: "dom"; elapsedMs: number }
  | { via: "network"; elapsedMs: number }
  | { via: "selector"; elapsedMs: number; selector: string }
  | { via: "timeout"; elapsedMs: number }
  | { via: "none"; elapsedMs: 0 };

// ─── per-tab environment state ──────────────────────────────────────

/**
 * A one-shot environment occurrence on a tab, reported ONCE on the next
 * response for that tab and then drained (the extension keeps a small capped
 * ring per tab). These are things that already happened and were handled —
 * the agent is informed, never blocked.
 */
export type TabEnvEvent =
  | {
      kind: "dialog";
      /** alert | confirm | prompt | beforeunload (CDP dialog type). */
      type: string;
      message?: string;
      /** How it was answered: "accept" or "dismiss". */
      disposition: string;
      /** True when a pre-armed browser_handle_dialog handler answered it (vs the safe-default). */
      wasArmed: boolean;
    }
  | {
      kind: "popup";
      /** The tab the popup opened as. */
      tabId: TabId;
      url: string;
      /** True when the extension restored focus to the previously-active tab. */
      restoredFocus: boolean;
      /**
       * True when auto-leasing was initiated: the opener held a lease when the
       * popup arrived, so the daemon claims the popup for that session
       * (popup_opened handler). Stamped extension-side before the claim
       * round-trips — the lease indicator on the popup is the confirmation.
       */
      leased: boolean;
    };

/**
 * Environment state stamped onto every extension response for a tab-targeted
 * command. `events` are drained one-shot occurrences; `fileChooser` and
 * `attachBlocked` are STANDING states re-stamped on every response until the
 * underlying condition clears. Lean by construction: the whole field is
 * omitted when there is nothing notable.
 */
export interface TabEnvState {
  events?: TabEnvEvent[];
  /**
   * Engine browser only: the user has used this page (through the host's viewer)
   * since the agent last snapshotted it. Re-snapshot before relying on refs.
   * OR-accumulated across the hops of one tool call.
   */
  userActed?: boolean;
  /**
   * Engine browser only: this call's input waited this many ms (integer) for
   * the user to let go of a key, mouse button or touch on the page before it
   * acted. Summed across the hops of one tool call.
   */
  waitedForUserMs?: number;
  /** A native file chooser was intercepted and is awaiting fulfilment via browser_upload. */
  fileChooser?: {
    /** CDP chooser mode: "selectSingle" | "selectMultiple". */
    mode: string;
    /** Backend node id of the triggering <input type=file>, when Chrome reports one. */
    backendNodeId?: number;
  };
  /** chrome.debugger.attach is failing on this tab (e.g. another extension holds it). */
  attachBlocked?: {
    error: string;
    /** Foreign chrome-extension:// frame origins present in the tab (likely culprits). */
    conflicting?: string[];
  };
}

// ─── privileged data primitives (no lease, no tab) ──────────────────

/**
 * Privileged HTTP request issued from the extension's service-worker context.
 * An MV3 SW with `host_permissions:["<all_urls>"]` is first-party for every
 * covered origin, so `credentials:"include"` attaches the user's REAL cookies
 * (including SameSite=Lax/Strict) and the response is CORS-exempt/readable —
 * neither of which a page-context `fetch` (via browser_evaluate) can do.
 * Routed lease-free (cookies attach by origin, not tab; no debugger needed).
 */
export interface FetchReq {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  credentials?: "include" | "same-origin" | "omit";
  /** AbortController deadline in ms (SW-side). */
  timeoutMs?: number;
  /**
   * Inline-body cap (characters of the text/base64 representation). The SW
   * caps the returned body to this UNLESS `save` is true (then it returns the
   * full body so the bridge can write it to disk, and the bridge caps the
   * inline copy). Protects the WS/SW from megabyte bodies the agent discards.
   */
  maxInlineBytes?: number;
  /** True when the bridge will offload the body to a file — SW returns full body. */
  save?: boolean;
}

/**
 * Response shape from a `fetch` ExtCommand. `body` (text flavours) XOR
 * `bodyBase64` (binary). `byteLength` is the FULL response size; `truncated`
 * means the inline representation was cut to `maxInlineBytes` (the full body
 * survives on disk when `save_to_path` was set). Set-Cookie is never present —
 * the Fetch spec forbids exposing it; read cookies via browser_cookies.
 */
export interface FetchResult {
  status: number;
  statusText: string;
  ok: boolean;
  finalUrl: string;
  headers: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  byteLength: number;
  truncated?: boolean;
}

/** Filter for a `cookies` ExtCommand — at least one of url/domain is required. */
export interface CookieFilter {
  url?: string;
  domain?: string;
  name?: string;
}

/** One cookie from `chrome.cookies.getAll` — includes httpOnly (which
 * `document.cookie` cannot see). Reads the default (non-incognito) store. */
export interface CookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  session: boolean;
  expirationDate?: number;
}

// ─── bridge → daemon ────────────────────────────────────────────────

export type BridgeRequest =
  | {
      id: string;
      type: "subscribe";
      sessionId: string;
      agentLabel?: string;
      token: string;
      /**
       * Bridge↔daemon protocol version (DAEMON_PROTOCOL_VERSION). Absent on
       * pre-version bridges, which are served exactly as before (chrome only).
       */
      protocolVersion?: number;
      /** Host browser identity (env BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID); unlocks `engine:<hostBrowserId>`. */
      hostBrowserId?: string;
    }
  | { id: string; type: "list_tabs"; query?: string; browser?: BrowserChoice }
  | {
      id: string;
      type: "open_tab";
      url: string;
      background?: boolean;
      windowId?: number;
      incognito?: boolean;
      browser?: BrowserChoice;
      /** Show the page to the user (engine browser: the host's viewer, without taking focus). */
      show?: boolean;
    }
  /**
   * Ask the daemon to exit so a newer bridge can replace it. Honoured only
   * from a subscribed session whose protocolVersion is HIGHER than the
   * daemon's own — an older or equal bridge can never take a daemon down.
   */
  /**
   * Protocol 7+: the daemon DRAINS instead of exiting at once — calls in
   * flight finish, every new request is refused `daemon_draining` (subscribe
   * still answers), and it exits when none is left. `takeoverNonce` (from
   * the replacing bridge, passed on to the daemon it spawns) tags the lease
   * handoff file the draining daemon writes on its way out
   * (DAEMON_HANDOFF_FILE); only the daemon started with that nonce loads it.
   */
  | { id: string; type: "shutdown"; reason?: string; takeoverNonce?: string }
  /**
   * Lease-free data reads. `browser` "chrome"/"engine" keeps the call in that
   * browser (protocol 6+); absent or "auto" = the engine browser when this
   * session holds an engine tab of that host, else chrome while connected.
   */
  | { id: string; type: "fetch"; req: FetchReq; browser?: BrowserChoice }
  | { id: string; type: "cookies"; filter: CookieFilter; browser?: BrowserChoice }
  /**
   * Close a tab. Another session's tab is refused `tab_leased` (as a claim
   * is) unless `force`, which the bridge sends only with a `reason`.
   */
  | { id: string; type: "close_tab"; tabId: TabId; force?: boolean; reason?: string }
  | {
      id: string;
      type: "switch_tab";
      tabId: TabId;
      force?: boolean;
      reason?: string;
    }
  | { id: string; type: "release_tab"; tabId?: TabId }
  | { id: string; type: "exec"; tabId: TabId; command: ExtCommand }
  /**
   * Which browsers are connected now: `{chrome, engine, engineReady}`
   * (booleans; `engine` is this session's own host browser, false without a
   * host browser id; `engineReady` — protocol 3+, absent before — is `engine`
   * AND its extension has confirmed). Lets a bridge decide whether a call
   * would land on a host browser that is not running (wake it) or not yet
   * confirmed (wait for it) before going ahead.
   */
  | { id: string; type: "browser_state" }
  /**
   * Answer once this session's host browser is connected AND its extension
   * has reported `engine_confirmed` (it holds the host's claimable set), or
   * fail with kind `engine_wait_timeout` after `timeoutMs`. Event-driven in
   * the daemon: no polling.
   */
  | { id: string; type: "await_engine"; timeoutMs: number };

// ─── daemon → bridge ────────────────────────────────────────────────

/**
 * Acted tab's identity, stamped by the daemon onto every `exec` response from
 * its `tabsCache` (no extra round trip). The bridge reads it via
 * `DaemonClient.takeTab()` to fill the automation-run surface member's
 * `target` (URL host); the title stays in the bridge. Omitted when the tab is unknown to the
 * cache. Lean-by-construction: never sent for non-exec responses.
 */
export interface BridgeTabMeta {
  url: string;
  title: string;
}

export type BridgeResponse =
  | { id: string; ok: true; result: unknown; env?: TabEnvState; tab?: BridgeTabMeta }
  | {
      id: string;
      ok: false;
      error: string;
      leasedBy?: string;
      since?: string;
      hint?: string;
      recovery?: string;
      kind?: string;
      env?: TabEnvState;
      tab?: BridgeTabMeta;
    };

/**
 * Protocol 7+: the last line a draining daemon writes on each bridge socket
 * (no `id`, so older bridges ignore it). Every request on that socket that
 * is still unanswered when it arrives never ran: the daemon answered all it
 * read before writing this and reads nothing after.
 */
export interface DaemonClosing {
  type: "daemon_closing";
}

// ─── daemon ↔ extension ─────────────────────────────────────────────

export type ExtCommand =
  | { kind: "tabs_query"; query?: string }
  | { kind: "get_focused_tab" }
  | {
      kind: "tabs_create";
      url: string;
      background?: boolean;
      /** Open into this specific window (chrome.tabs.create windowId). */
      windowId?: number;
      /**
       * Open in a fresh incognito window (chrome.windows.create). Best-effort:
       * a spanning-mode extension cannot load a page into an incognito main
       * frame, so the SW returns an honest error if Chrome refuses.
       */
      incognito?: boolean;
      /** Engine browser: ask the host to show the new page to the user. */
      show?: boolean;
      settle?: SettleOptions;
    }
  | { kind: "tabs_remove"; tabId: TabId }
  /**
   * Privileged first-party HTTP request from the SW context (see FetchReq).
   * Lease-free — no tabId, no debugger, never in the page's network log.
   */
  | { kind: "fetch"; req: FetchReq }
  /**
   * Read cookies (incl. httpOnly) from the default cookie store by origin/domain.
   * Lease-free — chrome.cookies.getAll, no tab, no debugger.
   */
  | { kind: "cookies"; filter: CookieFilter }
  | {
      kind: "navigate";
      url?: string;
      waitUntil?: "load" | "domcontentloaded";
      settle?: SettleOptions;
    }
  | { kind: "navigate_back"; settle?: SettleOptions }
  /**
   * Atomic tree + screenshot capture. Eliminates the layout-shift race that
   * a sequential snapshot-then-screenshot would suffer on SPAs (Suno,
   * ChatGPT, etc. fire layout-shifts on scroll/focus/hydration). The
   * extension uses a single `chrome.debugger` attach for the screenshot and
   * walks the tree inside the same promise.
   *
   * Either `withTree` or `withScreenshot` may be false — `{withTree:false,
   * withScreenshot:true}` yields a tree-less, pixels-only payload.
   *
   * Response shape (extension → daemon):
   *   { tree?: RawNode, screenshot?: { format, dataBase64, resizedTo? },
   *     cssViewport?: { w: number; h: number } }
   * `cssViewport` is surfaced only when `withTree:true` — the annotation hop
   * is the only consumer and it never runs without a fresh tree.
   */
  | {
      kind: "snapshot_capture";
      withTree: boolean;
      withScreenshot: boolean;
      viewportOnly?: boolean;
      limit?: number;
      format?: "png" | "jpeg";
      quality?: number;
      maxWidth?: number;
      /**
       * Phase 4b opt-in: after the main-frame walk, descend cross-origin OOPIFs
       * (executeScript into each frame's own realm) and splice their subtrees in
       * with `fN:`-namespaced refs + top-viewport rects. Default off — the base
       * snapshot never reaches into cross-origin frames (cost + privacy).
       */
      includeCrossOriginFrames?: boolean;
    }
  /**
   * Stateless image-in / image-out overlay. The bridge supplies the bitmap,
   * the CSS-pixel rect list (from the most recent snapshot), and the visual
   * constants; the extension draws ref badges using OffscreenCanvas in the
   * privileged service-worker context — no debugger attach, no page-script
   * injection, no CSP exposure.
   *
   * Lives in a separate hop (not folded into snapshot_capture) so the bridge
   * can decide whether to spend the annotation cycle and so each hop stays
   * independently testable. A tree-less capture (`withTree:false`) never calls this.
   *
   * Response shape: `{ format, dataBase64, resizedTo? }`.
   */
  | {
      kind: "annotate_image";
      imageBase64: string;
      format: "png" | "jpeg";
      quality?: number;
      rects: Array<{
        ref: string;
        rect: { x: number; y: number; w: number; h: number };
        /**
         * Whether the extension should stroke the bounding box for this rect.
         * Computed bridge-side: a rect that fully contains another annotated
         * rect has `drawStroke:false` (parent-bbox suppression — kills the
         * "WebArea root strokes the entire viewport" visual noise). The badge
         * always draws regardless so the agent can still target the parent.
         */
        drawStroke: boolean;
      }>;
      /**
       * Page CSS-pixel viewport at snapshot time (`window.innerWidth/Height`).
       * The extension derives canvas-pixel scale as `imgW / cssViewport.w`
       * (and `imgH / cssViewport.h`) — DPR drops out because it's baked into
       * both the post-resize bitmap and the CSS viewport identically, so the
       * formula is invariant to which hop did the resize.
       */
      cssViewport: { w: number; h: number };
      maxWidth?: number;
      constants: {
        BADGE_FILL: string;
        BADGE_TEXT_COLOR: string;
        BADGE_FONT: string;
        BBOX_STROKE: string;
        BBOX_STROKE_WIDTH: number;
        BADGE_PADDING: number;
        BADGE_OFFSET_Y: number;
        MIN_ANNOTATABLE_PX: number;
      };
    }
  | {
      kind: "console_messages";
      limit?: number;
      cursor?: string;
    }
  | {
      kind: "network_requests";
      limit?: number;
      cursor?: string;
      urlPattern?: string;
      type?: string[];
      methodIn?: string[];
      statusGte?: number;
      statusLt?: number;
    }
  | {
      kind: "click";
      ref: string;
      button?: "left" | "right" | "middle";
      clickCount?: 1 | 2 | 3;
      modifiers?: string[];
      settle?: SettleOptions;
    }
  | {
      kind: "type";
      ref: string;
      text: string;
      append?: boolean;
      trusted?: boolean;
      settle?: SettleOptions;
    }
  | {
      kind: "select_option";
      ref: string;
      value: string;
      settle?: SettleOptions;
    }
  | { kind: "hover"; ref: string; settle?: SettleOptions }
  | {
      kind: "scroll";
      ref?: string;
      deltaY?: number;
      deltaX?: number;
      settle?: SettleOptions;
    }
  /**
   * Two modes. TARGETED (ref or selector): sets the named `<input type=file>`'s
   * files from the base64 payloads (page-side, helpers.js::actUpload).
   * CHOOSER-FULFILMENT (no ref, no selector): answers the tab's pending
   * intercepted native file chooser via `DOM.setFileInputFiles` — `paths` are
   * ABSOLUTE local file paths handed to Chrome directly (no base64 read), and
   * `files` is unused. The pending chooser is a standing `TabEnvState.fileChooser`.
   */
  | {
      kind: "upload";
      ref?: string;
      selector?: string;
      files?: Array<{ name: string; mimeType: string; dataBase64: string }>;
      paths?: string[];
      settle?: SettleOptions;
    }
  /**
   * Drag the source ref's element onto the target ref's element. Page-side
   * synthetic events (helpers.js::actDrag) — no CDP `Input.*`, no window raise.
   * `mechanism` picks the event family: "native" fires the HTML5 DnD-API
   * sequence (dragstart→dragenter→dragover→drop→dragend with a shared
   * DataTransfer) for `draggable="true"` sources; "pointer" fires a
   * mousedown→interpolated-mousemove→mouseup pointer sequence for pointer-based
   * DnD libraries (SortableJS forceFallback, react-beautiful-dnd, kanban
   * boards). "auto" (default) inspects the source's `draggable` IDL flag and
   * picks native when set, pointer otherwise.
   */
  | {
      kind: "drag";
      ref: string;
      targetRef: string;
      mechanism?: "auto" | "native" | "pointer";
      settle?: SettleOptions;
    }
  /**
   * Drop files onto the target ref's element — synthesizes an HTML5
   * dragenter→dragover→drop sequence carrying the files in a constructed
   * DataTransfer (the page sees `dataTransfer.files`, same shape a real desktop
   * file-drop produces). Page-side (helpers.js::actDrop); reuses the upload
   * command's base64 file-payload shape.
   */
  | {
      kind: "drop";
      ref: string;
      files: Array<{ name: string; mimeType: string; dataBase64: string }>;
      settle?: SettleOptions;
    }
  | {
      kind: "press_key";
      key: string;
      modifiers?: string[];
      /**
       * Escalate from the default page-side synthetic KeyboardEvent to a TRUSTED
       * CDP `Input.dispatchKeyEvent`. Set when a widget gates on `event.isTrusted`
       * or needs the browser's own key handling (real form-submit on Enter, focus
       * navigation on Tab). Auto-asserts focus-emulation before dispatch. Costs the
       * "started debugging" infobar; see invariant #37. Omitted/false → synthetic.
       */
      trusted?: boolean;
      settle?: SettleOptions;
    }
  /**
   * Trusted coordinate click via CDP `Input.dispatchMouseEvent` (mouseMoved →
   * mousePressed → mouseReleased ×clickCount). Unlike `click` (ref-based,
   * page-side synthetic by default), this fires REAL browser mouse input at a
   * viewport coordinate — it hit-tests through overlays/iframes and satisfies
   * `event.isTrusted` gates. Coordinates are CSS pixels relative to the layout
   * viewport (same space as snapshot rects). Auto-asserts focus-emulation so a
   * backgrounded tab composites + hit-tests faithfully. See invariant #37.
   */
  | {
      kind: "click_xy";
      x: number;
      y: number;
      button?: "left" | "right" | "middle";
      clickCount?: 1 | 2 | 3;
      modifiers?: string[];
      settle?: SettleOptions;
    }
  /**
   * Trusted freehand pointer stroke via CDP `Input.dispatchMouseEvent`
   * (mousePressed → N×mouseMoved → mouseReleased, button held throughout). Draws
   * a continuous path through `points` (CSS-pixel viewport coords) — the input a
   * signature pad, canvas drawing tool, or pointer-DnD surface needs. Auto-asserts
   * focus-emulation. See invariant #37.
   */
  | {
      kind: "draw";
      points: Array<{ x: number; y: number }>;
      button?: "left" | "right" | "middle";
      settle?: SettleOptions;
    }
  /**
   * Run a JS expression in the page via CDP `Runtime.evaluate`. When `timeout`
   * is set (ms), it is passed to CDP so the in-page promise is ABORTED on expiry
   * (not left running unsupervised) and a `{timed_out:true, elapsedMs}` result
   * returns instead of a thrown error. Omitted → the daemon's ~30s watchdog is
   * the only bound (unchanged default). The daemon widens its own watchdog to
   * `timeout + buffer` (timeouts.ts) so it never fires before the in-page deadline.
   */
  | { kind: "evaluate"; expression: string; timeout?: number }
  /**
   * Read or write the OS clipboard as structured data — the content channel for
   * canvas-based spreadsheet/document/slide apps whose grid or document lives in a
   * `<canvas>`, not the DOM. The agent puts the selection on the clipboard with a
   * trusted Ctrl+C (`op:"read"`) or pastes written data with a trusted Ctrl+V
   * (`op:"write"`), and this command moves the structured payload across.
   *
   *  - read  → `execCommand('paste')` in the extension's ISOLATED content-script
   *    world, gated by the manifest `clipboardRead` permission (NOT the page's
   *    `clipboard-read`, which Chrome leaves at `prompt` for backgrounded tabs and
   *    silently returns empty for). Returns `{ text, html }` — `text` is the
   *    plain-text/TSV flavour (hidden `<textarea>`), `html` the rich flavour
   *    (hidden `contenteditable`), either possibly empty.
   *  - write → `navigator.clipboard.write([ClipboardItem])` in the page's MAIN
   *    world (clipboard-WRITE is granted for a focused secure context, so no
   *    manifest permission is needed). Writes `text/plain` always and `text/html`
   *    when `html` is supplied. Returns `{ written: true }`.
   *
   * Both ops first assert focus-emulation (the tab must read as focused for either
   * to succeed) — no window raise. The page itself never gains clipboard-read: the
   * privileged read runs only in the extension's own content-script context on the
   * agent-leased tab.
   */
  | { kind: "clipboard"; op: "read" }
  | { kind: "clipboard"; op: "write"; text: string; html?: string }
  /**
   * Read-only liveness probe for a single ref. Runs `__mcpResolveRef` in the
   * page and returns `{name, role, tag, rect}` while the ref's element is still
   * attached to the DOM, or `null` once it's gone. Used by the bridge's
   * non-evicting ref resolution: a ref that fell out of the latest snapshot
   * (pruner cap, scrolled out of viewport, hidden) is verified live via this
   * probe before the action fires, so genuinely-removed elements surface an
   * actionable error instead of a silent no-op. Performs no mutation and never
   * settles.
   */
  | { kind: "resolve_ref"; ref: string }
  | {
      kind: "wait_for";
      selector?: string;
      condition?: string;
      timeout?: number;
      networkIdle?: boolean;
      pollIntervalMs?: number;
    }
  /**
   * Toggle CDP focus-emulation (`Emulation.setFocusEmulationEnabled` + lifecycle
   * `active`) on the leased tab. This makes Chrome treat an occluded background tab
   * as visible + focused — WITHOUT raising the OS window — which resumes
   * `requestAnimationFrame`. It is a RENDERING/visibility aid: backgrounded canvas
   * SPAs (Google Sheets, Figma, Miro) route selection highlight, menu positioning,
   * and scroll through rAF, so without emulation they RENDER stale (and screenshots
   * look stale) even though the page's JS model stays live — input via synthetic DOM
   * events reaches the model regardless. Emulation is debugger-session-scoped (clears
   * on detach); the service worker re-asserts it on every fresh attach for flagged
   * tabs, and the disable path detaches promptly to revert all overrides. See
   * invariants #27/#28.
   */
  | { kind: "set_focus_emulation"; enabled: boolean }
  /**
   * Override the leased tab's viewport via CDP `Emulation.setDeviceMetricsOverride`
   * (debugger-session-scoped, same infra as focus-emulation — no window raise, no
   * focus theft). Resizes the visual viewport so `window.innerWidth/Height`, media
   * queries, and responsive layout reflect `width`×`height` in CSS pixels.
   * `deviceScaleFactor:0` (host-natural DPR) + `mobile:false` keep it a pure desktop
   * viewport resize. STICKY per-tab: the override is tracked SW-side in the
   * `deviceMetrics` Map and re-asserted on every fresh debugger attach, so it
   * survives the attach/detach churn of an action sequence; it clears on tab-close
   * or extension reload (and transiently when focus-emulation is disabled, which
   * detaches the debugger — re-asserted on the next attach).
   */
  | { kind: "resize"; width: number; height: number }
  /**
   * Pre-arm an auto-response for the leased tab's next native JS dialog
   * (alert / confirm / prompt / beforeunload). `Page.enable` is asserted
   * unconditionally on every fresh debugger attach (invariant #35), so a
   * global `Page.javascriptDialogOpening` listener catches every dialog on
   * any attached tab: an armed disposition answers per this command, else the
   * type-aware safe-default answers (dismiss; beforeunload accepts) — and
   * every auto-answer is reported as a `TabEnvState` dialog event. `disposition`
   * is "accept" or "dismiss"; `promptText` (only meaningful when accepting a
   * `prompt`) is fed into the dialog's input. `lifetime:"one_shot"` (default)
   * clears the disposition after the next dialog fires; `"sticky"` persists
   * until an explicit `clear:true` (xor with disposition) or tab close. The
   * debugger session is lease-owned (invariant #36), so both lifetimes ride
   * the standing attach and page-driven dialogs (timers, beforeunload) always
   * get the armed answer.
   */
  | {
      kind: "handle_dialog";
      disposition?: "accept" | "dismiss";
      promptText?: string;
      lifetime?: "one_shot" | "sticky";
      clear?: boolean;
    }
  /**
   * Raise the real OS browser window and activate the tab (`chrome.windows.update`
   * + `chrome.tabs.update({active})`). This GENUINELY steals the user's focus — the
   * sole sanctioned exception to the no-raise/no-activate invariants (#1/#2/#29).
   * Only for focus-dependent cases focus-emulation can't satisfy (OS file pickers,
   * clipboard-paste permission gates, drag-drop, native `:focus` UI). Returns the
   * previously-active tab so the agent can restore it.
   */
  | { kind: "bring_to_front" }
  /**
   * Engine browser only: show the tab in the host application's viewer without
   * taking his focus (the engine does it; the extension asks over HTTP).
   */
  | { kind: "show_tab" }
  | { kind: "indicator_state"; state: IndicatorState };

export interface IndicatorState {
  state: "leased" | "released";
  agentLabel?: string;
  /**
   * Brand label for the Chrome tab-group title (e.g. "Automation", "Acme").
   * Decorated by the daemon from `BROWSER_EXTENSION_TAB_GROUP_LABEL` so the same
   * generic MCP can ship under host-specific branding without per-build edits to
   * the extension. The extension uses `tabGroupBrand ?? "Automation"`.
   */
  tabGroupBrand?: string;
}

export interface ExtRequest {
  id: string;
  tabId?: TabId;
  command: ExtCommand;
}

export type ExtResponse =
  | { id: string; ok: true; result: unknown; env?: TabEnvState }
  | {
      id: string;
      ok: false;
      error: string;
      /** Machine-readable refusal code (e.g. not_agent_page, engine_unconfirmed). */
      code?: string;
      env?: TabEnvState;
    };

export type ExtEvent =
  /**
   * Liveness handshake sent by the extension on every WS open. `swStartedAt`
   * is when the MV3 service-worker instance woke — the daemon's dropout
   * journal uses it to tell an SW restart from a plain socket blip.
   * `engineConfirmed` (engine role only; absent from older extensions): the
   * guard's confirmation as state at connect time — true means the daemon
   * treats this socket as confirmed at once, exactly as if `engine_confirmed`
   * followed. A daemon that predates the field ignores it.
   */
  | { type: "hello"; version: string; swStartedAt?: number; engineConfirmed?: boolean }
  /** SW keepalive heartbeat (alarm-driven); the daemon ignores it. */
  | { type: "ping"; ts: number }
  | { type: "tab_closed"; tabId: TabId }
  | { type: "tab_created"; tab: TabInfo }
  | { type: "tab_updated"; tab: TabInfo }
  /**
   * A leased tab spawned a popup (`_blank` target / window.open). The
   * extension already reverted any focus theft and reported it on the
   * opener's env ring; the daemon auto-claims the popup for the opener's
   * session so the agent can act on it immediately.
   */
  | { type: "popup_opened"; openerTabId: TabId; tab: TabInfo }
  /**
   * Engine role only: the guard holds the host's claimable set, so the
   * extension can serve. Sent when the guard first confirms and again on
   * every relay connect while confirmed (a reconnect must re-announce it),
   * beside the `hello` flag that carries the same state. The daemon holds it
   * per browser for the current socket and forgets it when that socket
   * closes or is replaced. Any other event type is journalled
   * (`ext_unknown_message`), never acted on.
   */
  | { type: "engine_confirmed" }
  /**
   * Engine role only: request `requestId` (an input command) started
   * (`waiting:true`) or stopped (`false`) waiting for the user to let go of
   * the page. While it waits, the daemon's per-call deadline ends it with the
   * user-held error and sends `cancel_user_wait` so it never acts late.
   */
  | { type: "user_hold"; requestId: string; waiting: boolean };

/**
 * Daemon → extension, no reply: the call `requestId` is over (its deadline
 * passed while it waited for the user); end that wait without acting. Sent
 * only after the extension reported `user_hold` for it, so older extensions
 * never receive it.
 */
export interface ExtCancelUserWait {
  command: { kind: "cancel_user_wait"; requestId: string };
}

export type ExtMessage = ExtResponse | ExtEvent;

// ─── shared constants ───────────────────────────────────────────────

export const EXT_PORT_DEFAULT = 9223;
/** Relay port engine-role extensions dial. Only a versioned daemon opens it. */
export const ENGINE_EXT_PORT_DEFAULT = 9224;

/**
 * Bridge↔daemon protocol version. Bump when the daemon gains behaviour a
 * bridge depends on; a bridge that finds a LOWER version asks it to shut down
 * and spawns its own. Pre-version daemons answer subscribe with no version.
 *   1 — multi-browser routing (chrome + engine:<hostBrowserId>), shutdown request.
 *   2 — browser_state + await_engine (relays the extension's engine_confirmed),
 *       so a bridge can start its host browser on demand and wait for it.
 *   3 — engine confirmation held as state (from the extension's `hello` flag
 *       or `engine_confirmed`, current socket only); browser_state adds
 *       `engineReady` (connected AND confirmed), so a bridge goes straight on
 *       only when ready and only waits (no wake) while connected but
 *       unconfirmed; unknown extension messages journalled; not_agent_page
 *       refusals name the global tab id. Wire-additive: a v3 daemon serves
 *       older bridges and extensions unchanged.
 *   4 — engine input that waits for the user to let go (`user_hold`): the
 *       per-call deadline then fails with the user-held error and cancels the
 *       extension's wait (`cancel_user_wait`) so the input never lands after
 *       the call has failed. Wire-additive.
 *   5 — close_tab refuses another session's tab (`tab_leased`) unless
 *       `force` (with a reason), like switch_tab; a call that finds a browser
 *       that just dropped waits for its reconnection (bounded by the call's
 *       deadline) instead of the bridge resending after a sleep.
 *       Wire-additive.
 *   6 — fetch and cookies honour `browser`: "chrome" or "engine" keeps the
 *       read in that browser with no fallback (an older daemon ignores the
 *       field and would follow the auto rule). Wire-additive.
 *   7 — takeover drain: `shutdown` from a newer bridge lets calls in flight
 *       finish (new requests are refused `daemon_draining`, subscribe still
 *       answers) and the daemon exits when none is left, after sending
 *       `daemon_closing` (DaemonClosing) on every bridge socket; it hands its
 *       leases to the daemon started with the shutdown's `takeoverNonce`,
 *       where each holds its tab again once its session resubscribes.
 *       Wire-additive: older bridges see a plain error during a drain.
 *   8 — the takeover handoff also names the browsers connected to the old
 *       daemon; until each reconnects, a call for it waits for that
 *       connection within its own deadline instead of being refused in the
 *       gap. No wire change; it applies from the first takeover a v8 daemon
 *       hands off (a v7 daemon's handoff names no browsers).
 */
export const DAEMON_PROTOCOL_VERSION = 8;

/** First daemon protocol whose fetch/cookies honour `browser`. */
export const DATA_BROWSER_PROTOCOL_VERSION = 6;

/**
 * The daemon protocol a bridge WITHOUT a host browser id needs. A bridge
 * replaces an older daemon only when it needs something that daemon lacks:
 * a replacement restarts the daemon every agent on this machine shares (a
 * pre-7 daemon drops every session's leases; a 7+ one drains and hands them
 * on). Versions 2-4 changed only host-browser
 * behaviour, so a chrome-only bridge keeps any versioned daemon (5's
 * close_tab check and reconnect wait help it too, but not enough to restart
 * every agent's daemon: it gets them when that daemon next restarts). Raise this
 * (with DAEMON_PROTOCOL_VERSION) only when a bump changes what a bridge
 * driving the user's Chrome alone depends on.
 */
export const CHROME_ONLY_DAEMON_PROTOCOL = 1;

/** A browser a tab can live in. */
export type BrowserKind = "chrome" | "engine";
/** Tool-level browser choice; "auto" = chrome when connected, else engine. */
export type BrowserChoice = BrowserKind | "auto";
export const DAEMON_PORT_FILE = "daemon.port";
export const DAEMON_TOKEN_FILE = "subscribe.token";
export const DAEMON_LOCK_FILE = "daemon.lock";
/** Leases a draining daemon hands to its successor (protocol 7+), tagged with the takeover nonce. */
export const DAEMON_HANDOFF_FILE = "leases.handoff.json";
/** Env var carrying the takeover nonce to the daemon a replacing bridge spawns. */
export const TAKEOVER_NONCE_ENV = "BROWSER_AUTOMATION_MCP_TAKEOVER_NONCE";
/** Error kind and text for a request refused because the daemon is draining. */
export const DAEMON_DRAINING_KIND = "daemon_draining";
export const DAEMON_DRAINING_MESSAGE =
  "the browser daemon is being replaced by a newer one; try again in a moment";

/**
 * Loopback port the daemon binds for the WebSocket the Chrome extension dials.
 * Override via BROWSER_AUTOMATION_MCP_RELAY_PORT — useful when 9223 is taken.
 * If you override, you must also update the chrome URL in daemonUrl() in
 * browser-extension/background.js (and the probe URL in status.js / status.html);
 * the unpacked extension cannot read env vars.
 */
export function resolveExtPort(): number {
  return resolvePortEnv("BROWSER_AUTOMATION_MCP_RELAY_PORT", EXT_PORT_DEFAULT);
}

/**
 * Loopback port engine-role extensions dial (`?browser=engine:<hostBrowserId>`).
 * Override via BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT; the engine writes
 * the same port into the extension's `engine-role.js` (`relayPort`).
 */
export function resolveEngineExtPort(): number {
  return resolvePortEnv(
    "BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT",
    ENGINE_EXT_PORT_DEFAULT,
  );
}

function resolvePortEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    console.error(
      `[browser-automation-mcp] ${name}="${raw}" is not a valid port; falling back to ${fallback}`,
    );
    return fallback;
  }
  return parsed;
}

/**
 * Chrome extension ID derived from the pinned CRX `key` in `browser-extension/manifest.json`.
 * The daemon checks every WebSocket upgrade's `Origin` header against `chrome-extension://<id>` —
 * browsers set Origin from the executing context and web pages cannot forge it, so this gives
 * us per-extension authentication without any user-visible token paste.
 */
export const BROWSER_EXTENSION_ID = "ifoggnihepkfpokholefpgpcgiikkeke";
export const BROWSER_EXTENSION_ORIGIN = `chrome-extension://${BROWSER_EXTENSION_ID}`;
