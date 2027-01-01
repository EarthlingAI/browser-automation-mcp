# browser-automation-mcp

Cross-tab control of the user's real authenticated Chrome session via a passive MV3 extension. 29 tools across tabs, observation, interaction, and lease-free data primitives (`browser_fetch` / `browser_cookies`) — actions run in the background by default, never raising the window or stealing focus. The one exception is `browser_activate_tab(level:"foreground")`, an explicit opt-in focus-steal for OS file pickers / clipboard / drag-drop; the default `browser_activate_tab(level:"render")` resumes faithful rendering of a backgrounded canvas tab without any window raise.

## Setup

```bash
npm install
npm run build              # esbuild → dist/index.js + dist/test-exports.mjs
```

Wire into the host agent's MCP config:

```jsonc
// .mcp.json (or equivalent MCP client config)
"browser-automation-mcp": {
  "command": "node",
  "args": ["tools/browser-automation-mcp/dist/index.js"]
}
```

### Load the Chrome extension

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `browser-extension/` directory. The extension's options page (`status.html`) shows live daemon-connection state.

If a Reload doesn't take after rebuilding the extension, do a full Remove + Load unpacked — Chrome's Reload button sometimes leaves the MV3 service worker on stale handlers.

### CLI flags

| Flag             | Description                                                                 |
| ---------------- | --------------------------------------------------------------------------- |
| `--agent <label>` | Human-readable label surfaced in lease records. Useful when multiple agent sessions share one browser. |
| `--daemon`       | Internal — run as the singleton daemon. Bridges spawn this automatically.   |

## Tools

All tools are prefixed `browser_*`. Action tools (any tool that mutates the page) take four extra parameters injected by the action-tool wrapper — listed once below to avoid repetition in every table.

### Auto-snapshot + settle (every action tool)

| Parameter          | Type    | Default | Description                                                                                  |
| ------------------ | ------- | ------- | -------------------------------------------------------------------------------------------- |
| `snapshot`         | boolean | `true`  | Auto-refresh the a11y tree after the action. Set `false` to skip for back-to-back actions.   |
| `delay`            | number  | `0.1`   | Seconds to wait before the auto-snapshot fires. Increase for slow transitions (0.5 menus, 1.0 dialogs, 2.0+ page nav). |
| `wait_for_settle`  | string  | `"dom"` | Settle signal: `"dom"` (first DOM mutation), `"network"` (first request), `"selector:<css>"` (named selector), or `"none"` (return immediately). |
| `settle_timeout`   | int     | `1500`  | Max ms to wait for the settle signal before returning anyway.                                |

### Tabs & sessions

#### `browser_list_tabs` (read-only)

List open tabs in every browser this session can reach (or one, with `browser`). Returns `id`, `page`, `windowId`, `active`, `leasedBy`, `incognito`, `browser`. In the engine browser only the pages this agent may use are listed. Lease-free. There is no address or title; `page` is only the kind of page — see [Other tabs' details](#other-tabs-details).

| Parameter | Type   | Default  | Description                                       |
| --------- | ------ | -------- | ------------------------------------------------- |
| `query`   | string | —        | Substring filter on the full title/URL, which the result does not show (case-insensitive). |
| `browser` | enum   | —        | Narrow to `"user"` (the user's own browser) or `"engine"` (a browser run by the host application). Omit for every reachable browser. See [Two browsers](#two-browsers). |

#### `browser_open_tab`

Open a URL in a new tab and auto-claim the lease. Defaults to background — never raises the window or activates the tab.

| Parameter    | Type    | Default | Description                                              |
| ------------ | ------- | ------- | -------------------------------------------------------- |
| `url`        | string  | —       | URL to open (validated).                                 |
| `background` | boolean | `true`  | Open without raising the browser window or activating the tab. |
| `windowId`   | int     | —       | Open the tab in this existing window (from `browser_list_tabs`) instead of the current one. |
| `incognito`  | boolean | `false` | Open in an incognito window. Fails with an honest error if the extension isn't allowed in incognito (spanning mode can't script an incognito frame); the half-created window is removed, not leaked. The engine browser has no incognito. |
| `browser`    | enum    | the server's default | `"user"` \| `"engine"` \| `"auto"` (the user's browser while its extension is connected, else engine). Omitted: `BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER` (default `auto`); with `user` there and the user's browser not connected the call fails plainly and nothing opens in the engine browser. |
| `show`       | boolean | `false` | Show the page to the user. Engine browser: shown in the host application's viewer without taking focus. Chrome: the tab opens active (same as `background:false`). At `auto`, `show:true` picks the engine browser when this bridge has one and it is connected, else Chrome. |

Returns `{ id, url, title, browser, navigated, settledAt, previousActiveTab, incognito }` — `navigated:false` signals the SPA dropped the requested URL to its root. In the engine browser the host application opens the page (under its own tab cap) and the extension never calls `chrome.tabs.create`.

#### `browser_close_tab`

Close a tab by id and release its lease. The tab leaves its tab group first, so the browser does not keep the emptied group as a saved group. A tab another session holds is refused `tab_leased` (with `leasedBy`, `since`, `hint`) exactly as `browser_switch_tab` refuses its claim, unless `force:true` with a `reason`.

| Parameter | Type    | Default | Description                       |
| --------- | ------- | ------- | --------------------------------- |
| `tabId`   | int     | —       | Tab id from `browser_list_tabs`.  |
| `force`   | boolean | `false` | Close a tab another session holds. Requires `reason`. |
| `reason`  | string  | —       | Why. Required with `force:true`.  |

#### `browser_switch_tab`

Claim the lease on an existing tab so this session can act on it. Errors with `leasedBy` if held; pass `force:true` with a `reason` to revoke.

| Parameter | Type    | Default | Description                                              |
| --------- | ------- | ------- | -------------------------------------------------------- |
| `tabId`   | int     | —       | Tab id from `browser_list_tabs`.                         |
| `force`   | boolean | `false` | Revoke another session's lease. Requires `reason`.       |
| `reason`  | string  | —       | Why you are revoking. Required when `force:true`.        |

Returns `{ claimed, previousActiveTab, previousActiveTabError? }` — `previousActiveTab` is explicit `null` when no foreground tab was found.

#### `browser_release_tab`

Release the lease on a tab so another session can claim it. The tab stays open. Omit `tabId` to release all leases held by this session.

| Parameter | Type | Default | Description                              |
| --------- | ---- | ------- | ---------------------------------------- |
| `tabId`   | int  | —       | Tab id to release. Omit to release all.  |

### Activation & focus

#### `browser_activate_tab`

One tool for the whole backgrounded-tab visibility spectrum, selected by an ordered `level`:

| `level` | What it does | Window raise / focus theft |
| --- | --- | --- |
| `"background"` | Drop CDP focus-emulation; the tab returns to Chrome's natural background throttling (~0fps `requestAnimationFrame`). | No |
| `"render"` (default) | Enable CDP focus-emulation so Chrome renders the tab as if visible+focused. Backgrounded canvas SPAs (Google Sheets, Figma, Miro) throttle `requestAnimationFrame` to ~0fps, so screenshots and on-screen selection/scroll/menu rendering can look stale even though the page's JS model stays live — this restores faithful rendering. A **rendering/visibility aid, NOT required for input**: synthetic events and ordinary actions reach the page regardless. | No |
| `"foreground"` | Genuinely raise the browser window and activate the tab — **the only level that STEALS the user's focus**. Reserve for focus-dependent flows emulation can't satisfy: OS file pickers, clipboard-paste permission prompts, drag-and-drop, native `:focus`-gated UI. | Yes |
| `"show"` | Let the user see the page. Engine browser: shown to the user in the host application's viewer without taking focus (`show_tab` → `showPath`). Chrome: identical to `"foreground"`. | Chrome only |

| Parameter | Type | Default     | Description                                                                                       |
| --------- | ---- | ----------- | ------------------------------------------------------------------------------------------------- |
| `level`   | enum | `"render"`  | `"background"` \| `"render"` \| `"foreground"` \| `"show"` — see table above.                    |
| `tabId`   | int  | last leased | Tab id. Omit to use the current leased tab.                                                       |

`"render"`/`"background"` return `{ focusEmulation: boolean }`. Enabling (`"render"`) keeps the debugger warm and re-asserts emulation on each subsequent action, so rendering stays live across an action sequence; `"background"` detaches the debugger promptly, dropping the tab straight back to Chrome's natural background throttling. Because emulation toggles the page's visibility/focus state (and the debugger detaches/re-attaches between actions), pages with visibility/focus-gated logic — analytics beacons, ad-refresh, autoplay-resume — may fire those handlers repeatedly while emulation is held.

`"foreground"` returns `{ broughtToFront, windowId, previousActiveTab }` — `previousActiveTab` (`null` if no foreground tab was found) lets you restore the user's prior tab afterward. Requires a lease on the target tab. Most canvas/rendering needs are met by `"render"` — only escalate to `"foreground"` when a native focus gate truly requires it.

#### `browser_resize`

Resize the leased tab's viewport to `width`×`height` CSS pixels via CDP `Emulation.setDeviceMetricsOverride` — the same debugger-scoped infra as `browser_activate_tab(level:"render")`, so **no window raise and no focus theft**. `window.innerWidth/Height`, media queries, and responsive layout reflect the new size, letting you exercise mobile/tablet/desktop breakpoints. The override is **sticky per tab**: it's re-asserted on every fresh debugger attach (alongside focus-emulation), so it survives the attach/detach churn of an action sequence, and it clears on tab close or extension reload. Disabling focus-emulation (`browser_activate_tab(level:"background")`) detaches the debugger and transiently drops the override until the next debugger-attaching action re-asserts it. Auto-snapshots the reflowed layout.

| Parameter | Type | Default     | Description                          |
| --------- | ---- | ----------- | ------------------------------------ |
| `width`   | int  | —           | Viewport width in CSS pixels (1-16384).  |
| `height`  | int  | —           | Viewport height in CSS pixels (1-16384). |
| `tabId`   | int  | last leased | Tab id. Omit to use the current leased tab. |

Returns `{ resized: { width, height } }`.

#### `browser_handle_dialog`

Pre-arm an auto-response for the leased tab's next native JS dialog (`alert` / `confirm` / `prompt` / `beforeunload`). Native dialogs block the page until answered, so call this **before** the action that triggers one — typically right before a `browser_click` on a button you know fires a `confirm()`.

| Parameter     | Type   | Default      | Description                                                                                              |
| ------------- | ------ | ------------ | -------------------------------------------------------------------------------------------------------- |
| `disposition` | enum   | —            | `"accept"` (click OK) or `"dismiss"` (click Cancel). Omit when clearing.                                 |
| `promptText`  | string | —            | Text to enter into a `prompt()` dialog before accepting. Only meaningful with `disposition:"accept"`.    |
| `lifetime`    | enum   | `"one_shot"` | `"one_shot"` auto-clears after the next dialog fires; `"sticky"` persists until you call again with `clear:true`. |
| `clear`       | bool   | `false`      | Disarm any existing handler on this tab. Mutually exclusive with `disposition`.                          |
| `tabId`       | int    | last leased  | Tab id. Omit to use the current leased tab.                                                              |

Returns `{ dialogHandler: { disposition, promptText?, lifetime } }` on arm, `{ dialogHandler: null }` on clear.

**Type-aware safe-default — no tool can block on a native dialog, and no auto-answer is ever silent.** Uses CDP `Page.javascriptDialogOpening` + `Page.handleJavaScriptDialog` under the hood — no window raise, no focus theft. `Page.*` is enabled **unconditionally** on every debugger-attached tab (the debugger is held for the whole lease), and a global listener answers every `Page.javascriptDialogOpening`. The armed disposition always wins when set; otherwise the safe-default is **type-aware**: `alert`/`confirm`/`prompt` are DISMISSED, while `beforeunload` is ACCEPTED — but only when the agent is actively driving the tab (a command in flight, or within a ~2 s grace after one). A `beforeunload` on an idle leased tab falls back to DISMISS, so the user's own close/navigate keeps its unsaved-changes protection. Without this safe-default, Chrome does NOT auto-dismiss background-tab dialogs while the debugger is attached, so an unhandled dialog would block the page — wedging the next agent call until the daemon's per-command watchdog fired (10 s for synthetic-event actions like `browser_click`, 30 s for slower commands). Every auto-answer — armed or defaulted — is reported back on the next tool response's `environment` field as a `{kind:"dialog", type, message, disposition, wasArmed}` event (see [Environment awareness](#environment-awareness)), so a `confirm()` the page fired mid-action never vanishes silently. `handle_dialog` arming therefore does one thing: **upgrade** the answer (disposition and/or `promptText`) for the next (one-shot) or all (sticky) dialogs on the tab.

Because the lease owns the debugger session (see [Lease model](#lease-model)), both `one_shot` and `sticky` armings are answered for as long as you hold the lease — page-driven dialogs from timers, network responses, or `beforeunload` included.

**`clear:true` reverts to the safe-default, not to Chrome's default.** Once cleared, subsequent dialogs are auto-dismissed by the global listener (while the debugger remains attached for any reason). If you need a different disposition mid-session, re-arm rather than relying on Chrome's "natural" background-tab behaviour — the debugger's presence suppresses Chrome's policy, so "natural" is not what you get.

### Observation

#### `browser_snapshot`

Pruned accessibility-tree snapshot of the leased tab. Returns nodes with stable numeric `ref` IDs to target in interaction tools. `screenshot` is tri-state:

| `screenshot` | What you get | Use when |
| --- | --- | --- |
| `"off"` (default) | Tree only, no image block | You only need refs and don't need to see the page |
| `"annotated"` | Tree + image with each ref's number badged on its element | Vision-guided action planning (default for "I want to see what I'm doing") |
| `"raw"` | Tree + clean pixels (no badges) | Saving a chart, capturing an artifact, or showing the page as the user sees it |

Once `"annotated"` or `"raw"` is set, every subsequent action's auto-snapshot returns the image in the same mode. Set back to `"off"` to drop back to tree-only.

| Parameter      | Type                                  | Default      | Description                                                              |
| -------------- | ------------------------------------- | ------------ | ------------------------------------------------------------------------ |
| `tabId`        | int                                   | last leased  | Tab to snapshot.                                                         |
| `detail`       | enum                                  | `"standard"` | `"standard"` = the semantic tree (interactive/nav/data/table nodes + every named node); `"full"` = entire a11y tree including unnamed structural wrappers. |
| `maxChars`     | int                                   | `25000`      | Longest outline to return, in characters. A longer page is shown from the top in document order, with a `NOTE:` giving the ref to continue `from`. Range 2000-100000. `NOTE:` lines and JSON escaping come on top. Replayed on auto-snapshots unless given with `scope`. |
| `from`         | string                                | —            | Read on from this ref instead of the top; its ancestors are repeated for context. Per-call only. |
| `find`         | string                                | —            | Return only nodes whose text contains this (case-insensitive), each with its ancestors and nearest neighbours. Searches the whole page. Per-call only. |
| `viewportOnly` | boolean                               | `false`      | Restrict snapshot to the visible viewport. Default `false` — the tree spans the whole page. |
| `screenshot`   | `"off"` \| `"annotated"` \| `"raw"` | `"off"`      | See table above. Replays on auto-snapshot until set back to `"off"`. Costs ~150-250ms per action when `"annotated"`. |
| `quality`      | int                                   | `70`         | JPEG quality (1-100). Ignored for PNG saves. Applies to inline (always JPEG) and to any `.jpg`/`.jpeg` save target. |
| `maxWidth`     | int                                   | —            | Downscale the screenshot to at most this width (preserves aspect ratio). Range 64-4096. |
| `scope`        | string                                | —            | Snapshot only the subtree rooted at this ref (from a prior snapshot of the same tab) — the drill-down lever for large pages or one region/table/row. `maxChars`/`viewportOnly` apply within the scope, and text cut for length is shown in full. Per-call only: never replayed, and a scoped snapshot never disturbs the action-diff baseline. For an `fN:` ref, pass `includeCrossOriginFrames:true` on the same call. |
| `save_to_path` | bool \| string                        | `false`      | Write the image to disk. **String paths drive the image format** (`.png`/`.jpg`/`.jpeg`); inline-only and auto-name use JPEG. See "Save to disk" below. |
| `save_tree_to_path` | bool \| string                   | `false`      | Write the FULL uncapped outline (no `maxChars`, no viewport filter) to disk — `true` auto-names `tree_<tab>_<ms>.txt`; a string path must end `.txt`/`.md`. Refs in the file are actable like any other. Per-call only, never replayed. Returns `treeSavedTo` (or non-fatal `treeSaveError`). |

**Snapshot meta.** Every response includes `meta.total_candidates` — the whole page's node count, whatever part of it is shown. A page longer than `maxChars` sets `meta.truncated: { shown, total, continue_from }`; a `find` sets `meta.matches`. `meta.notice` says what was left out and how to get it, and is repeated above the outline as a `NOTE: ` line. When the page has child frames, `meta.frames` lists each as `{ url, descended }` — `descended:false` marks a cross-origin (or unreachable) frame whose content the default snapshot did not traverse. A scoped snapshot adds `meta.scope` (the ref it was rooted at).

**Auto-snapshot carries the image forward.** Once you call `browser_snapshot(screenshot:"annotated")` or `browser_snapshot(screenshot:"raw")`, every subsequent action-tool auto-snapshot replays the visual params (`screenshot`, `quality`, `maxWidth`) — the agent sees one image per action, not just per explicit snapshot. `save_to_path`, `save_tree_to_path`, `scope`, `from`, and `find` are NEVER replayed.

**Pixel-accurate badges.** The annotation hop derives canvas-pixel scale from the actual final bitmap dimensions vs. the page's CSS viewport (`scaleX = imgW / cssViewport.w`), so ref badges land on the right elements regardless of browser zoom or device pixel ratio — including the `maxWidth`-resized path.

#### `browser_console_messages` (read-only)

Recent console output from the leased tab (log, warn, error). Supports cursor pagination.

| Parameter | Type   | Default      | Description                                                  |
| --------- | ------ | ------------ | ------------------------------------------------------------ |
| `tabId`   | int    | last leased  | Tab to read from.                                            |
| `limit`   | int    | `50`         | Max entries returned. Range 1-500.                           |
| `cursor`  | string | —            | Opaque cursor from a prior call's `next_cursor`.             |

#### `browser_network_requests` (read-only)

Recent network requests from the leased tab. For unfamiliar SPAs, call this first to discover real backend endpoints from xhr/fetch traffic before guessing endpoint paths.

| Parameter    | Type   | Default                                | Description                                                                                |
| ------------ | ------ | -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `tabId`      | int    | last leased                            | Tab to read from.                                                                          |
| `limit`      | int    | `50`                                   | Max entries returned. Range 1-500.                                                         |
| `cursor`     | string | —                                      | Opaque cursor from a prior call's `next_cursor`.                                           |
| `urlPattern` | string | —                                      | URL filter. Plain string = substring match. Wrap in `/.../` for regex (e.g. `/\/api\//`).  |
| `type`       | enum[] | `["xmlhttprequest","fetch","document"]` | Resource types: `xmlhttprequest`, `fetch`, `image`, `script`, `document`, `stylesheet`, `other`. |
| `methodIn`   | enum[] | all                                    | HTTP methods: `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, `HEAD`.                  |
| `statusGte`  | int    | —                                      | Include only responses with status >= this.                                                |
| `statusLt`   | int    | —                                      | Include only responses with status < this.                                                 |

### Navigation

#### `browser_navigate`

Navigate the leased tab to a URL. Omit `url` to reload the current page.

| Parameter   | Type   | Default              | Description                                       |
| ----------- | ------ | -------------------- | ------------------------------------------------- |
| `url`       | string | —                    | URL to navigate to. Omit to reload.               |
| `tabId`     | int    | last leased          | Tab to navigate.                                  |
| `waitUntil` | enum   | `"domcontentloaded"` | `"load"` or `"domcontentloaded"`.                 |

#### `browser_navigate_back`

Go back to the previous entry in the leased tab's history. The extension reads the history through CDP `Page.getNavigationHistory` and traverses with `Page.navigateToHistoryEntry` on the lease-held debugger session (no extra infobar), so entries the agent created without a user gesture are not skipped the way the browser's Back button (`chrome.tabs.goBack`) skips them; it crosses origins and restores from the back/forward cache like a real Back. With no earlier page — the first entry, or only the tab's initial blank page before it — it fails with `no_earlier_page` and changes nothing. If the debugger attach is blocked it falls back to `chrome.tabs.goBack`. The target choice lives in `browser-extension/history.js`.

| Parameter | Type | Default      | Description     |
| --------- | ---- | ------------ | --------------- |
| `tabId`   | int  | last leased  | Tab to act on.  |

### Interaction

#### `browser_click`

Click an element by `ref` from a recent snapshot. Supports modifiers, double/right click. Page-side synthetic by default; set `trusted:true` to escalate to a real CDP coordinate click at the ref's centre for widgets that gate on `event.isTrusted` or sit under an overlay (costs the debugger infobar — see invariant #37).

| Parameter    | Type     | Default  | Description                                              |
| ------------ | -------- | -------- | -------------------------------------------------------- |
| `ref`        | string   | —        | Element ref from `browser_snapshot` (e.g. `"5"`).        |
| `tabId`      | int      | last     | Tab to act on.                                           |
| `button`     | enum     | `"left"` | `"left"`, `"right"`, or `"middle"`.                      |
| `clickCount` | 1 \| 2 \| 3 | `1`     | Single, double, or triple click.                         |
| `modifiers`  | string[] | —        | Keys held during click, e.g. `["Control"]`, `["Shift"]`. |
| `trusted`    | boolean  | `false`  | Fire a real CDP mouse click at the ref's centre instead of a synthetic event. |

#### `browser_type`

Type text into a textbox by `ref`. Clears existing value unless `append:true`.

| Parameter | Type    | Default | Description                                       |
| --------- | ------- | ------- | ------------------------------------------------- |
| `ref`     | string  | —       | Element ref from `browser_snapshot`.              |
| `text`    | string  | —       | Text to type.                                     |
| `tabId`   | int     | last    | Tab to act on.                                    |
| `append`  | boolean | `false` | Append instead of clearing first.                 |

#### `browser_select_option`

Select an option in a `<select>` element by value or visible label.

| Parameter | Type   | Default | Description                                |
| --------- | ------ | ------- | ------------------------------------------ |
| `ref`     | string | —       | Element ref to a `<select>`.               |
| `value`   | string | —       | Option value or visible label.             |
| `tabId`   | int    | last    | Tab to act on.                             |

#### `browser_fill_form`

Fill several form fields in one batch — faster than one `browser_type`/`browser_select_option` per field. Each field reuses the single-field actions via `kind`. Fields apply in order, back-to-back with no inter-field settle; a single auto-snapshot after the batch covers the final repaint. Purely bridge-side — it sequences the existing `type`/`select_option`/`click` extension commands, so no extension reload is needed for it.

| Parameter | Type     | Default | Description                                                          |
| --------- | -------- | ------- | -------------------------------------------------------------------- |
| `fields`  | object[] | —       | Fields to fill (1+), applied in order. Each is `{ref, value?, kind?}`. |
| `tabId`   | int      | last    | Tab to act on.                                                       |

Each field object:

| Field   | Type   | Default  | Description                                                                                   |
| ------- | ------ | -------- | --------------------------------------------------------------------------------------------- |
| `ref`   | string | —        | Element ref from `browser_snapshot`.                                                          |
| `value` | string | —        | Text for `kind:"type"`, or option value/label for `kind:"select_option"`. Omit for `kind:"click"`. |
| `kind`  | enum   | `"type"` | `"type"` (textbox), `"select_option"` (`<select>`), or `"click"` (checkbox/radio).            |

Returns `{ filled, fields: [{ref, kind, result}, ...] }`. A `"type"`/`"select_option"` field with no `value` is rejected.

#### `browser_hover`

Hover the pointer over an element by `ref`. Useful for revealing hover menus.

| Parameter | Type   | Default | Description           |
| --------- | ------ | ------- | --------------------- |
| `ref`     | string | —       | Element ref to hover. |
| `tabId`   | int    | last    | Tab to act on.        |

#### `browser_scroll`

Scroll the page or a specific scrollable element by deltas (positive = down/right).

| Parameter | Type   | Default | Description                                       |
| --------- | ------ | ------- | ------------------------------------------------- |
| `ref`     | string | —       | Element ref to scroll. Omit to scroll the page.   |
| `tabId`   | int    | last    | Tab to act on.                                    |
| `deltaY`  | number | `400`   | Vertical scroll delta.                            |
| `deltaX`  | number | `0`     | Horizontal scroll delta.                          |

#### `browser_upload`

Upload local files, three targeting modes — provide **at most one** of `ref` / `selector`:

1. **`ref`** — a file input from a snapshot. The straightforward case.
2. **`selector`** — a hidden or portal-mounted file input that never receives a ref (e.g. a create-post dialog whose `<input type=file>` lives outside the pruned a11y tree): resolved page-side with `document.querySelector` and the files are set on it **in place** — the node is never moved (relocating it detaches it from the host UI's event wiring and can stall the dialog).
3. **Targetless (neither)** — fulfil a **standing intercepted file chooser**. On every leased tab, `Page.setInterceptFileChooserDialog` suppresses the native OS picker; when the page opens a chooser (a real "Upload" button click), the interception surfaces as a standing `fileChooser` state on the `environment` field and as a `NOTE:` lead on the next snapshot. A targetless `browser_upload(files:[...])` then fulfils it directly via `DOM.setFileInputFiles` — no OS picker, no focus theft. Errors honestly when no chooser is standing, or when the chooser has no DOM anchor (a File System Access API picker — recover via `browser_activate_tab(level:"foreground")` and the native dialog).

| Parameter  | Type     | Default | Description                                            |
| ---------- | -------- | ------- | ----------------------------------------------------- |
| `ref`      | string   | —       | Element ref to a file input (from `browser_snapshot`). |
| `selector` | string   | —       | CSS selector for a file input, resolved in place.      |
| `files`    | string[] | —       | **Absolute** paths to local files (1+). Targetless mode rejects relative paths outright (they'd resolve against the bridge process's cwd, not yours) and stat-validates each file before any hop. |
| `tabId`    | int      | last    | Tab to act on.                                         |

Max 10 files, 25 MB per file, 50 MB total (ref/selector modes, which ship file bytes). Targetless mode sends **paths, not bytes** — the browser reads the files itself, so the size limits don't apply.

**Trade-offs of always-on interception:** while a tab is leased, the **user's own** manual uploads on that tab are intercepted too (fulfil them with a targetless upload, or release the lease). And a chooser opened from inside a **cross-origin iframe** (an OOPIF — e.g. an embedded editor) bypasses interception entirely, opening the native OS picker; recover by dismissing it and targeting the frame's input directly with a ref-targeted upload (`includeCrossOriginFrames:true` snapshot → `fN:` ref).

#### `browser_drag`

Drag the source element (`ref`) onto a target element (`targetRef`). All synthetic and page-side — no window raise, no focus theft. `mechanism` picks the event family:

- `"auto"` (default) — inspect the source's `draggable` flag: use `"native"` when set, `"pointer"` otherwise.
- `"native"` — HTML5 drag-and-drop events (`dragstart`→`dragenter`→`dragover`→`drop`→`dragend`) sharing one `DataTransfer`. Drives `draggable="true"` sources: file managers, HTML5-DnD demos, SortableJS default config.
- `"pointer"` — a mouse/pointer press→interpolated-move→release sequence. Drives pointer-based libraries: react-beautiful-dnd, SortableJS `forceFallback`, most kanban boards.

Synthetic events are `isTrusted:false`; if a library gates on trust and neither mechanism moves the element, escalate to `browser_activate_tab(level:"foreground")` for a native gesture. Pass `mechanism` explicitly to override the auto heuristic.

| Parameter   | Type   | Default  | Description                                              |
| ----------- | ------ | -------- | -------------------------------------------------------- |
| `ref`       | string | —        | Source element ref to drag.                              |
| `targetRef` | string | —        | Target element ref to drop onto.                         |
| `mechanism` | enum   | `"auto"` | `"auto"` / `"native"` / `"pointer"` (see above).         |
| `tabId`     | int    | last     | Tab to act on.                                           |

Returns `{ dragged, to, mechanism }` (the resolved mechanism). An unknown `targetRef` is rejected with a nearby-refs error before any action.

#### `browser_drop`

Drop local files onto a drop-zone element by `ref` — synthesizes the HTML5 `dragenter`→`dragover`→`drop` sequence carrying the files in a `DataTransfer`, exactly as a desktop file-drop would. Use for "drag files here" upload zones that expose no `<input type=file>` for `browser_upload` to target.

| Parameter | Type     | Default | Description                          |
| --------- | -------- | ------- | ------------------------------------ |
| `ref`     | string   | —       | Drop-target element ref.             |
| `files`   | string[] | —       | Absolute paths to local files (1+).  |
| `tabId`   | int      | last    | Tab to act on.                       |

Same file limits as `browser_upload` (10 files, 25 MB each, 50 MB total). Returns `{ dropped, ref }`.

#### `browser_click_xy`

Click at an absolute `(x, y)` CSS-pixel coordinate in the viewport via a **trusted** CDP mouse event — it hit-tests through overlays/iframes and satisfies `event.isTrusted` gates that page-side synthetic clicks can't. Use when there's no usable ref (cross-origin iframe, `<canvas>` widget, a custom control that ignores synthetic events). Coordinates share the snapshot's coordinate space (top-left origin, pre-scroll); an out-of-viewport coordinate is rejected with an actionable error. Costs the debugger infobar and auto-asserts focus-emulation. Prefer `browser_click(ref)` for ordinary elements.

| Parameter    | Type     | Default  | Description                                       |
| ------------ | -------- | -------- | ------------------------------------------------- |
| `x`          | number   | —        | Viewport X in CSS pixels (left origin).           |
| `y`          | number   | —        | Viewport Y in CSS pixels (top origin).            |
| `tabId`      | int      | last     | Tab to act on.                                    |
| `button`     | enum     | `"left"` | `"left"`, `"right"`, or `"middle"`.               |
| `clickCount` | 1 \| 2 \| 3 | `1`    | Single, double, or triple click.                  |
| `modifiers`  | string[] | —        | Keys held during click, e.g. `["Control"]`.       |

Returns `{ clicked:{x,y}, trusted:true, button, clickCount }`.

#### `browser_draw`

Draw a continuous pointer stroke through a list of `(x, y)` CSS-pixel viewport coordinates via **trusted** CDP mouse events (press → moves → release, button held throughout). For signature pads, canvas drawing surfaces, slider drags, and pointer-based drag-and-drop that need real coordinate input. Give at least 2 points; more points trace a smoother path. Costs the debugger infobar and auto-asserts focus-emulation.

| Parameter | Type     | Default  | Description                                            |
| --------- | -------- | -------- | ------------------------------------------------------ |
| `points`  | object[] | —        | Ordered `{x, y}` viewport coordinates to trace (2+).   |
| `tabId`   | int      | last     | Tab to act on.                                         |
| `button`  | enum     | `"left"` | `"left"`, `"right"`, or `"middle"`.                    |

Returns `{ drew:{points:N} }`. A coordinate outside the known viewport is rejected before any action.

#### `browser_press_key`

Press a keyboard shortcut at page level. Key names follow `KeyboardEvent.key`. Synthetic by default; set `trusted:true` to escalate to a real CDP key event for inputs that gate on `event.isTrusted` or need the browser's own key handling (real form-submit on Enter, focus navigation on Tab).

| Parameter   | Type     | Default | Description                                            |
| ----------- | -------- | ------- | ------------------------------------------------------ |
| `key`       | string   | —       | e.g. `"Enter"`, `"Tab"`, `"a"`, `"F5"`.                |
| `tabId`     | int      | last    | Tab to act on.                                         |
| `modifiers` | string[] | —       | e.g. `["Control"]`, `["Shift", "Alt"]`.                |
| `trusted`   | boolean  | `false` | Fire a real CDP key event instead of a synthetic one.  |

#### `browser_evaluate`

Run a JS expression in the leased tab and return the JSON-serialisable result. Strings come back as strings (not char-indexed objects). For unfamiliar SPAs, call `browser_network_requests` first to discover real backend endpoints.

| Parameter    | Type   | Default | Description                                                                      |
| ------------ | ------ | ------- | -------------------------------------------------------------------------------- |
| `expression` | string | —       | JS expression; the value of the last expression is returned.                     |
| `tabId`      | int    | last    | Tab to act on.                                                                   |
| `timeout`    | int    | —       | Max ms for the expression (including any awaited promise) before CDP aborts it and a `{timed_out:true, elapsedMs}` result returns. Omit for the default ~30s watchdog; max 300000 (5 min). Set this for long async loops so a runaway promise can't keep running unsupervised. |

On timeout, returns `{ timed_out: true, elapsedMs, hint }` rather than a thrown error — the in-page promise is aborted, not left running. The daemon widens its own watchdog to `timeout + 5s` so it never fires before the in-page deadline.

#### `browser_wait_for` (read-only)

Wait for a CSS selector, a JS predicate, network idle, or a timeout. Exactly one of `selector`, `condition`, or `networkIdle:true` must be set.

| Parameter          | Type    | Default | Description                                                                                  |
| ------------------ | ------- | ------- | -------------------------------------------------------------------------------------------- |
| `selector`         | string  | —       | CSS selector to wait for. Pass raw — JSON layer handles escaping.                            |
| `condition`        | string  | —       | JS expression evaluated in-page on a polling loop. Use for state-machine SPAs (data-status, aria-busy, react state). |
| `networkIdle`      | boolean | `false` | Wait until no network activity for 500ms.                                                    |
| `timeout`          | int     | `10000` | Max wait in ms. Range 0-300000 (5 minutes).                                                  |
| `poll_interval_ms` | int     | `250`   | Polling interval for `condition` mode. Range 50-5000.                                        |
| `tabId`            | int     | last    | Tab to act on.                                                                               |

Condition mode runs through `chrome.debugger Runtime.evaluate` to bypass strict-CSP sites' `unsafe-eval` restrictions (Suno, ChatGPT, banks). The daemon's watchdog matches the command's `timeout` (plus a 5 s safety buffer), so the full schema-max of 5 minutes is honoured end-to-end.

### Data primitives (privileged, lease-free)

`browser_fetch` and `browser_cookies` bypass the observe-act loop entirely — no tab lease, no debugger, no `environment` field. Paired with `browser_network_requests` (discover a logged-in site's real endpoints) and `browser_evaluate` (page-context JS), they let you drive a site's own backend API directly.

#### `browser_fetch`

Issue an HTTP request from the extension's own service-worker context — **first-party** for the target origin. Unlike `fetch()` inside `browser_evaluate` (page-context, CORS-blocked, SameSite-limited), this attaches the user's real cookies (`credentials:"include"` by default, incl. httpOnly and SameSite=Lax/Strict) and reads the response CORS-exempt. `Set-Cookie` is never exposed (Fetch-spec rule — read cookies with `browser_cookies`). Uses the default (non-incognito) cookie store; the request never appears in the page's own network log.

| Parameter          | Type    | Default     | Description                                                                                     |
| ------------------ | ------- | ----------- | ---------------------------------------------------------------------------------------------- |
| `url`              | string  | —           | Absolute URL to request.                                                                       |
| `method`           | string  | `GET`       | HTTP method.                                                                                    |
| `headers`          | object  | —           | Extra request headers as `{name: value}`.                                                       |
| `body`             | string  | —           | Request body (e.g. a JSON string for a POST). Set a matching content-type header.               |
| `credentials`      | enum    | `include`   | `include` (attach cookies), `same-origin`, or `omit` (anonymous).                               |
| `timeout`          | int     | `30000`     | Ms before abort. Max 300000.                                                                    |
| `max_inline_bytes` | int     | `25000`     | Cap on the inline body. Larger → cut (`truncated:true`); use `save_to_path` for the full body.  |
| `save_to_path`     | bool\|string | `false`| Write the body to disk and return `fetchedTo`. `true` → auto-name `<outputs_dir>/fetch_<ms>.{txt\|bin}` (`.txt` for text, `.bin` for binary); string → explicit path (relative resolves to outputs_dir, `..` rejected). |

Returns `{ status, statusText, ok, finalUrl, headers, body \| bodyBase64, byteLength, truncated?, previewTruncated?, fetchedTo? }`. Binary responses come back as `bodyBase64`. Two independent size signals: **`truncated`** = the SW cut the body at its 25 MB hard ceiling; **`previewTruncated`** = the FULL body is on disk (`fetchedTo`) and the inline copy is a preview cut to `max_inline_bytes`. The inline preview is always cut on a safe boundary (text trims a dangling surrogate; base64 cuts on a 4-char quantum) so it never carries a torn sequence. A save-path failure is non-fatal (`fetchError`); the inline body still returns.

#### `browser_cookies` (read-only)

Read cookies from the default (non-incognito) store by origin/domain — **including httpOnly** cookies that `document.cookie` (via `browser_evaluate`) cannot see. Use to inspect a site's auth/session state, or to grab a cookie to replay through `browser_fetch`. Read-only — there is no cookie write/delete surface by design.

| Parameter | Type   | Default | Description                                                                        |
| --------- | ------ | ------- | --------------------------------------------------------------------------------- |
| `url`     | string | —       | Cookies that would be sent to this URL (host + path scoped). One of url/domain required. |
| `domain`  | string | —       | All cookies for this domain (and subdomains). One of url/domain required.          |
| `name`    | string | —       | Filter to cookies with this exact name.                                            |

Returns session + persistent cookies with `{ name, value, domain, path, secure, httpOnly, sameSite, session, expirationDate? }`. CHIPS partitioned cookies are not returned (the unpartitioned jar only).

## Annotations

| Tool                       | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
| -------------------------- | ------------ | --------------- | -------------- | ------------- |
| `browser_list_tabs`        | ✓            | —               | ✓              | ✓             |
| `browser_open_tab`         | —            | —               | —              | ✓             |
| `browser_close_tab`        | —            | ✓               | ✓              | ✓             |
| `browser_switch_tab`       | —            | —               | ✓              | ✓             |
| `browser_release_tab`      | —            | —               | ✓              | ✓             |
| `browser_activate_tab`     | —            | —               | ✓              | ✓             |
| `browser_resize`           | —            | —               | ✓              | ✓             |
| `browser_handle_dialog`    | —            | —               | ✓              | ✓             |
| `browser_snapshot`         | —            | ✓               | —              | ✓             |
| `browser_console_messages` | ✓            | —               | ✓              | ✓             |
| `browser_network_requests` | ✓            | —               | ✓              | ✓             |
| `browser_navigate`         | —            | ✓               | —              | ✓             |
| `browser_navigate_back`    | —            | ✓               | —              | ✓             |
| `browser_click`            | —            | ✓               | —              | ✓             |
| `browser_click_xy`         | —            | ✓               | —              | ✓             |
| `browser_draw`             | —            | ✓               | —              | ✓             |
| `browser_type`             | —            | ✓               | —              | ✓             |
| `browser_select_option`    | —            | ✓               | —              | ✓             |
| `browser_fill_form`        | —            | ✓               | —              | ✓             |
| `browser_hover`            | —            | —               | —              | ✓             |
| `browser_scroll`           | —            | —               | —              | ✓             |
| `browser_upload`           | —            | ✓               | —              | ✓             |
| `browser_drag`             | —            | ✓               | —              | ✓             |
| `browser_drop`             | —            | ✓               | —              | ✓             |
| `browser_press_key`        | —            | ✓               | —              | ✓             |
| `browser_evaluate`         | —            | ✓               | —              | ✓             |
| `browser_wait_for`         | ✓            | —               | ✓              | ✓             |
| `browser_fetch`            | —            | ✓               | —              | ✓             |
| `browser_cookies`          | ✓            | —               | ✓              | ✓             |

The full policy is sweep-tested in `scripts/tests/annotations.test.mjs`.

## Architecture

```
AI agent ──MCP/stdio──▶ bridge process ──TCP loopback──▶ daemon ──WebSocket :9223──▶ MV3 extension ──chrome.tabs/.scripting/.debugger──▶ user's tabs
          (one per                                       (singleton,                   ("Browser Automation Bridge",
          agent session)                                  owns leases)                  loaded into user's Chrome)
```

Three processes for two reasons:

1. **Multi-agent.** Each agent session spawns its own bridge MCP process. Bridges share one daemon, which shares one extension. Per-tab leases at the daemon layer keep concurrent agents from clobbering each other.
2. **Background by default.** The MV3 extension uses `chrome.tabs.create({active:false})` and `chrome.debugger Page.captureScreenshot` — never `captureVisibleTab`. Exactly two tab activations are sanctioned: the explicit `browser_activate_tab(level:"foreground")` escape hatch (`chrome.windows.update({focused:true})` + `chrome.tabs.update({active:true})` — the only *acquisitive* one), and the *restorative* activation of the popup net, which hands focus **back** to the user's previously-active tab when an agent-driven click's `_blank`/`window.open` popup steals it. `browser_activate_tab(level:"render")` resumes faithful rendering via CDP focus-emulation with no window raise. The user keeps focus unless they invoke `browser_activate_tab(level:"foreground")`.

The daemon auto-spawns from the first bridge that finds the port unbound, through a short-lived launcher (the same entry with `--daemon-launch`) that starts it detached and exits, so the daemon is no descendant of any bridge: a host stopping a bridge by killing its process tree never takes down the daemon the other bridges share. The daemon ends itself when the last subscribed bridge disconnects (journalled `daemon_exit {reason:"no bridges"}`, endpoint files removed); the socket close is the only signal, with no idle timer. Connections that never subscribe (endpoint probes) neither keep it alive nor end it, browser relay sockets do not count, and a takeover drain keeps owning its own exit. Known hole: a bridge that dies between spawning the daemon and subscribing leaves it idle until a later bridge subscribes and leaves — the next bridge finds and reuses it. Authentication uses Origin-header gating: the daemon checks every WebSocket upgrade against `chrome-extension://<id>` (extension ID pinned by the CRX `key` in `manifest.json`). Browsers set `Origin` from the executing context and JS cannot override it — web pages cannot impersonate the extension, no user-visible token paste required.

### Two browsers

The same tools drive two kinds of browser. Agents and the default-browser setting name them by whose they are, `"user"` and `"engine"`; the keys below are what the bridge, daemon and extension use between themselves. The user's browser keeps the key `chrome` there whichever brand it is, because every bridge on a machine shares one daemon and that key changes only with a protocol version. `src/bridge/meta.ts` (`wireBrowser`, `agentTab`) is the only crossing, so no tool schema, description or result shows `chrome` as a browser name.

- **`chrome`** — the user's own browser (Chrome, Edge or another Chromium-family browser) with the installed extension, dialling the classic relay `ws://127.0.0.1:9223` (no query, or `?browser=chrome`). Unchanged.
- **`engine:<hostBrowserId>`** — a browser run by the host application that embeds this server, loading a byte copy of `browser-extension/` plus the host-written files below. It dials the **host relay** (default `9224`, `BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT`) as `?browser=engine:<hostBrowserId>`. Only a versioned daemon opens that port, so an old daemon never answers a host browser, and a host browser can never replace the user's Chrome socket (each relay refuses the other kind at the upgrade; both are Origin-gated).

A bridge reaches the host browser only when it runs with `BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID`; only then do the server instructions mention it.

**Routing.** One socket per browser, replace-on-reconnect per browser. Tab ids stay numeric: chrome keeps its own ids, each host browser gets an index (hash of its id) and its ids are offset by `index × 10¹²` (`src/daemon/browsers.ts`). Commands route by tab id; results, events, popup env events and `previousActiveTab` are translated; every tab result carries `browser`. A bridge reaches `chrome` plus its own `engine:<hostBrowserId>` only — another host browser's tab is refused `not_agent_page` before any hop. `browser_list_tabs` lists every reachable connected browser unless narrowed. `browser_open_tab` at `auto` picks chrome while connected, else the host browser; with `show:true` it picks the host browser when connected. A `browser_open_tab` that names no `browser` uses `BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER` (`auto`, `chrome` or `engine`; the tool text and server instructions state it); `browser_list_tabs` still lists every reachable browser unless narrowed. `browser_fetch`/`browser_cookies` take the same `browser` (the call's wins, else that setting): `chrome` or `engine` is that browser with no fallback, so a caller can keep a read out of the host browser's profile; at `auto` they go to the host browser when the session holds a host-browser tab on that host, else follow the auto rule. Disconnect errors are per browser — unless the host starts its browser on demand (wake URL, below).

### Host browser contract

What a host application provides to run its own browser through these tools:

1. **Role file.** In its copy of `browser-extension/`, overwrite `engine-role.js` with `export default {role: "engine"};` (the checked-in stub is `export default {};`), optionally with `build: "<marker>"` beside `role`, a string the host derives from its copy's content. Nothing else goes in it.
   **Cached code.** Chrome keeps a registered extension service worker's cached script (static imports included, so `engine-role.js` too) in the profile, and may run it in place of a changed copy. A host that copies the extension must change the manifest `version` whenever the code changes (keeping the real one in `version_name`, say), and must not rely on that alone: measured on Chrome 158 (2026-12-18), the first `Extensions.loadUnpacked` after a browser restart ran the previous copy's code even with a new version, while `chrome.runtime.getManifest()` already reported the new manifest. Uninstalling and loading again (or a second load in the same browser run) ran the copy on disk. So a host writes a `build` marker into the role file and, after loading, reads `globalThis.__browserAutomationHost.build` from the worker: only a worker reporting the marker it just wrote runs its copy.
2. **`host.json`** beside it — read by the worker at runtime with `cache:"no-store"` on every host call, never imported:

   ```json
   {
     "token": "<bearer token for the host API>",
     "hostBrowserId": "<identity; the bridge sets the same in BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID>",
     "relayPort": 9224,
     "baseUrl": "http://127.0.0.1:<port>",
     "claimablePath": "/…/claimable",
     "pagesPath": "/…/pages",
     "showPath": "/…/pages/{target_id}/show",
     "heldPath": "/…/pages/held"
   }
   ```
   The host writes `host.json` **before** loading its copy. At worker start the extension reads it once (no retry): a copy whose role is engine but whose `host.json` is missing or unreadable, or whose role file is the stub while a `host.json` is present (a torn copy), **refuses to serve** — it never connects at all (in particular never as the user's Chrome) and `__browserAutomationHost.status()` reports `state:"refused"` with the `reason` (`role:"off"` for the stub case, whose only host surface is that status).
3. **Endpoints** (all with `Authorization: Bearer <token>`):
   - `GET {baseUrl}{claimablePath}` → `{"targets": ["<CDP targetId>", …], "owner_input": {"<targetId>": <int seq>}, "owner_held": ["<targetId>", …], "launch": "<id>", "seq": <int>}`:
     - `targets` — the pages this agent may use.
     - `owner_input` — per page, a sequence that advances whenever the user gives input through the host's viewer.
     - `owner_held` — the full current set of claimable pages where the user holds a key, mouse button or touch now. State, not an event: the guard replaces its set from every payload, never patches it, so a missed push is caught up by the next payload.
     - `opened_from` — `{"<targetId>": "<opener targetId>"}`, only for a window the host adopted whose opener page is also claimable. In the engine browser a tab is a pop-up only when its target is listed here (Chrome's `openerTabId` is ignored: Chrome sets it to the active tab on pages the host opens). Replaced whole from every payload.
     - `launch` (new per browser launch) and `seq` (restarts at 0 per launch, +1 per change; a fetch returns the current seq) — payload order. Within one launch the guard drops a payload whose `seq` is not newer than the newest applied (equal = same state), so a fetch answer that arrives after a newer push cannot undo it; a different `launch` is applied as a new launch. A payload without `seq` (an older host) is applied as it arrives. Dropped payloads are counted (`diagnostics.staleSkipped`).
   - `POST {baseUrl}{pagesPath}` `{"url", "show"}` → `{"target_id"}` — the host opens the page (under its own tab cap) and makes it claimable before replying; the extension never calls `chrome.tabs.create` there.
   - `POST {baseUrl}{showPath}` (`{target_id}` substituted) — show a held page in the host's viewer without taking focus.
   - `POST {baseUrl}{heldPath}` (optional; absent = never sent) `{"launch", "seq", "held": ["<targetId>", …], "busy": "<targetId>" | null}` → `{"applied": bool}` — whenever the pages this extension's agents hold leases on, or the page an action is running on now (`busy`: the most recent dispatch still in flight), change. `launch` is the newest payload's; `seq` rises per report, taken from the clock so it keeps rising across worker restarts in one launch. One POST at a time: changes meanwhile are sent as the latest state when it completes (no timer); a failed POST is retried only on the next change. Nothing in the user's Chrome.
4. **Wake (optional).** `BROWSER_AUTOMATION_MCP_HOST_WAKE_URL` beside the browser id: a host whose browser starts on demand gives the bridge a route that starts it — a loopback `http(s)` URL (`localhost`, `127.x.x.x`, `[::1]`); any other value is ignored with a logged reason. The bridge `POST`s to it (no body, no auth header) only when a call would land on the host browser and it is not connected; when it is connected but its extension has not confirmed yet, the call only waits (`await_engine`, same limit, no `POST`); only a ready browser (connected and confirmed, `browser_state.engineReady`) is used at once — `browser:"engine"`, or `auto` resolving to it (`browser_open_tab` with `show:true`, or the user's Chrome not connected). A default `browser_list_tabs` (no `browser`) never wakes it, nor do `browser_fetch`/`browser_cookies` (they serve only origins of tabs held there), tab-bound calls, or an `incognito:true` open (the host browser has none). The route answers once the browser runs:
   - `200 {"browser": "running" | "started"}` — the call then waits until the extension of that host browser has connected **and** confirmed (the guard holds the claimable set; the extension reports `engine_confirmed`, the daemon answers the bridge's `await_engine`), then proceeds. The POST and the wait share one limit, `HOST_BROWSER_START_LIMIT_MS` (30 s, `src/bridge/wake.ts`); past it the call fails with one plain error naming where it stopped: the host never answered the start ("did not start"), or the browser started or was already running but its extension did not connect and confirm ("… but did not connect and become ready").
   - `403` off this machine; `503 {"error", "code", "detail"}` when it cannot start — `code:"conflict"` (disabled or unavailable until its configuration changes) or `"retry_later"` (with `Retry-After` when known). Any non-200 becomes one plain error carrying the host's `error` message.

   Concurrent calls in one bridge share one in-flight wake POST per host browser id; each caller keeps its own deadline (the limit from when it called) and its failure message names its own wait (and says when it joined a start already in progress); the POST is aborted only when every caller has given up. Separate bridges may each POST once, so the route must join a start already in progress. Absent, nothing is ever woken.
5. **Push.** The host may attach to the extension's service worker over CDP and evaluate `globalThis.__browserAutomationHost.update({targets, owner_input, owner_held, launch, seq})` (same shape and order rule as the fetch); changes take effect at once.
6. **Status (diagnostics).** `globalThis.__browserAutomationHost.build` is the role file's `build` (or `null`), from the running code. `globalThis.__browserAutomationHost.status()` returns plain JSON (a few KB at most, bounded rings of 5): the guard's `role`, `state`, `reason`, `claimable` (count), `claimableTargets` (first 20), `allowedTabs`, `allowedTargets` (tab → target), `fetchAttempts`, `confirmedAt`, `launch` and `seq` of the newest applied payload (once one carried them); `build` (as above) and `manifestVersion` (`chrome.runtime.getManifest().version`, which reads the manifest on disk, not the running code); `heldReport` `{seq, inFlight}` when `host.json` has a `heldPath`; `state:"refused"` with its `reason` for a torn copy; `diagnostics` — `applies` `{fetch, push}`, `staleSkipped`, `applyFailures`, `remapFailures`, `confirmHookRuns`, `hookFailures`, `recentErrors` `[{at, where, error}]` (`where`: `remap`, `apply:fetch|push`, `hook:confirm|change`); and `relay` — `realm` (unique per evaluation of the worker script; also sent in `hello`), `socket` (`none|connecting|open|closing|closed`), `socketSeq`, `connects`, `opens`, `closes`, `sent`, `confirmAnnounced`, `sendsDropped` (per message type; command replies count as `response`), `lastDropped` `[{type, readyState, socketSeq, at}]`, and `popups` `[{at, openerTabId, tabId, why, readyState, socketSeq}]` where `why` is the guard's account of the tab (`targetId`, `targetClaimable`, `inAllowedTabs`, `allowed`). Read it as opaque JSON; field names may grow.

**Guard** (`browser-extension/engine-guard.js`). At every worker start the guard is *unconfirmed*: every command touching a tab, the tab list, cookies, fetch or the network log is refused `engine_unconfirmed`. There is no retry timer: while unconfirmed the set is fetched again (one shared fetch) when the relay socket opens, on the keep-alive alarm, and before refusing a command that needs it; a host push applies it directly; once confirmed, a tab outside the set is refused `not_agent_page`. Besides the dispatcher gate, `chrome.debugger.attach`, `chrome.scripting.executeScript`, `chrome.cookies.getAll`, `chrome.tabs.update` and `chrome.tabs.remove` are wrapped at worker evaluation, so event paths (debugger re-attach, popup net, indicator injection) are refused too. No global `webRequest` listener in engine role: one listener filtered to each claimed tab, added on claim and removed on release/revocation. Tab lists and events show only claimable pages; a page leaving the set is detached (whenever a debugger session exists or is being established) and reported closed, which drops its lease. A claim (`browser_switch_tab`) stands only once the guard accepts the lease, so a page outside the set, or no page at all, is refused `not_agent_page` and leaves no lease. A pop-up (a tab whose target the host lists in `opened_from` with a held opener) is reported once (the `popup` env event, `leased:true`) and auto-leased when the host adopts it, at once or a moment later; a page the host opens for the agent is never one; a tab the host keeps for itself is never reported. No in-page indicator is painted in engine role — the host marks agent pages in its own UI. `browser_cookies`/`browser_fetch` serve only the origins of tabs the agent holds (`not_agent_origin`; a redirect off them is refused).

**Confirmation is state.** In engine role the extension's `hello` carries `engineConfirmed` (true once the guard's confirm hooks have run — the set is known and its first tab mapping attempted, so a tab list right after holds the claimable pages), and it also sends `engine_confirmed` from those hooks and on every connect after them (an older daemon reads only the event). The daemon holds the flag per host browser for its current socket only (a replaced socket's messages never set it; a close clears it), so `await_engine` answers at once once it is set. The guard runs its confirm hooks once per worker life, after the first apply that gets past its tab-mapping step — a mapping failure is counted and never holds them back. A tab is allowed only while its mapped target is in the current set. Every change to the allowed tabs — from a payload or from a re-map on a tab miss (`assertTab`, `tabOfTarget`) — reports its own diff to the change hooks, in order, through one swap point; a revocation is reported at once from the mapping already held, before the payload's re-map. Extension messages of a type the daemon does not know are journalled as `ext_unknown_message` (1st, 10th, 100th … per browser and type), never acted on. A `not_agent_page` refusal from the engine browser names the agent's global tab id (the daemon translates the browser's own id).

**User activity.** While a page's `owner_input` sequence is ahead of its value at the agent's claim or last tree snapshot, every response for the tab carries `environment.userActed: true` (OR-accumulated across one tool call's hops). User activity alone never refuses the agent; on a page the user is viewing, the shared-focus rules below can.

**Shared focus.** The host's payload also carries `owner_viewing`: the claimable pages the user has a live view of (state, replaced whole, ordered like `owner_held`; absent = nobody viewing). The user's typing through the viewer goes to the page's real focus, so on a viewed page an agent input action never moves it, and `type` never overwrites text the user typed that the agent was not shown. (A trusted `press_key` select-all and delete still can.) Viewed is read once at action start (`background.js::dispatch`, `guard.userViewing`); unviewed pages act as before. Page-side state lives in `inject/helpers.js` ("shared focus") per document and goes with the document on navigation. *User focus* is the deep `activeElement` (open shadow roots, same-origin frames) when it is an editable field (text input, textarea, contenteditable, select) and not the agent's *virtual focus* (per document, the element its last input action targeted or left focused); a focused cross-origin frame counts as user focus too. With user focus present:
- *Synthetic* `type`, `select_option`, `click`, `upload`, `drag`, `drop`, clipboard read, and `browser_fill_form`'s hops: in one synchronous page task, save the user's field and selection (selection range, or the contenteditable `Range`), act exactly as on an unviewed page, and restore them (for actions that focus nothing themselves, only if focus moved). The site sees the same events plus a blur/focus on the user's field; no user key can interleave.
- `press_key` (synthetic): the key goes to the virtual focus, or the page body when there is none — never the user's field.
- *Trusted* `type` (`trusted:true`), `press_key` (`trusted:true`), `click_xy`/`click(trusted)` and `draw`: `shared_begin` saves the user's focus (for a key, moves focus to the virtual focus or off the user's field), CDP input is dispatched, `shared_end` always restores it — even if the view closed mid-action. These span several tasks, so **a key the user presses in that short window can land in the agent's field**; this is accepted.
- After a `type` whose user focus was restored, the field is re-read after the settle; if non-empty text did not change it (formatting and masks are allowed) the call fails `kind:"not_taken"` — never a false success.

Refusals (stable `kind`, no waits or timers): `user_typing_here` — "The user is typing in this field; use another field or ask them." (a `type` or `select_option` whose target is the user's focused field; evaluated per call). `user_text_unseen` — a replace, `append:false`, of a field holding text that may be the user's and that this session was not shown whole; the message names the whole field's ref to scope a snapshot to, and append is always allowed. Any text the agent did not itself just write counts as possibly the user's, including text there before the agent first looked and text that changed with no input event (an editor's own paste). A tree snapshot stamps each field whose text is new and carries the stamp with that text; trusted `beforeinput`/`input` outside an agent action also moves the stamp on. The bridge keeps a stamp only when the outline or diff it returned printed all of that text (`src/snapshot/seen.ts`), judged by what the walk reports: a mention chip or button in an editor is shown by its label, and typed text in an editor that is folded away, `aria-hidden` or `inert`, a field's inside it included, is never printed, so such an editor can only be appended to. It sends the kept stamps with a replace; the page allows it only while the field still holds the text that was stamped, and checks again once the field is focused, since a page may restore a draft then. A field that shows a mask only while focused is refused for the same reason: nothing tells the two apart. A search, a later part, cut text or a saved tree file does not count. Two limits: a password counts as shown by its dots, since the agent can never read it and a wrong one must stay correctable; and after trusted typing the field must be shown again before a replace, since the user's keys can land in it meanwhile. `user_typing_elsewhere` — a `type` into a field inside an embedded cross-origin frame (`fN:` ref) while the user has focus on the page: that frame's own world cannot save or restore the user's focus around it in one task, so it refuses instead.

**User holding input.** An input command — `navigate`, `navigate_back`, `click`, `click_xy`, `draw`, `type`, `select_option`, `hover`, `scroll`, `upload`, `press_key`, `drag`, `drop` and `clipboard` write (so `browser_fill_form`'s hops too) — on a page in `owner_held` waits until a payload no longer lists it, then acts; its result carries `environment.waitedForUserMs` (integer ms, summed across one tool call's hops). Reads (snapshot, evaluate, tab lists, network, console, cookies, fetch, waits, clipboard read) never wait. No timer and no polling: the wait ends only on a payload (`dispatchesInput`/`waitForUserRelease` in `engine-guard.js`; the dispatcher calls it in `background.js::dispatch`), the page leaving the set or its tab closing (`not_agent_page`), losing the feed — the worker's relay socket closing, or a host fetch failing while confirmed — (`engine_unconfirmed`, nothing done), or the call's existing deadline. While waiting the extension tells the daemon (`user_hold`); if the daemon's per-call watchdog (`daemon/timeouts.ts::inferExtTimeout`, 10 s for the fast input kinds, 30 s for navigate/upload/clipboard) passes meanwhile, the call fails `kind:"user_held"` with exactly "The user held a key or button on this page for the whole call; try again." and the daemon sends `cancel_user_wait` so the input never lands late. The user's Chrome never waits.

**Daemon versioning.** `subscribe` carries `protocolVersion` (`DAEMON_PROTOCOL_VERSION`) and `hostBrowserId`; a versioned daemon answers with its own version. A newer daemon keeps serving older bridges (no version → chrome only, the old wire shapes) and the installed Chrome extension unchanged. Version 2 adds `browser_state` and `await_engine` (the wake); a bridge left on an older daemon never wakes the host browser. Version 4 adds the user-hold wait (`user_hold` from the extension, the user-held deadline error, `cancel_user_wait` to the extension); without it a deadline passing while input waits reads as a plain extension timeout and is not cancelled. Version 3 holds the engine browser's confirmation as state (the extension's `hello` flag or `engine_confirmed`, current socket only), adds `engineReady` to `browser_state`, journals unknown extension messages and names global tab ids in `not_agent_page` refusals; a v3 bridge with a host browser id replaces a v2 daemon through the path below, and on a daemon without `engineReady` keeps the v2 rule (a connected host browser is used at once). Version 5: `close_tab` refuses another session's tab (`tab_leased`) unless forced, and a call that finds a browser whose socket just dropped (not closed on purpose; within 30 s) waits for its reconnection — the connection is the signal — bounded by the call's own deadline; the bridge no longer resends after a sleep. A bridge on an older daemon gets neither. Version 6: `fetch` and `cookies` honour `browser`; a bridge refuses a pinned read (`daemon_outdated`) rather than send it to an older daemon that would ignore the pin, except a `chrome` pin from a chrome-only bridge, whose reads are Chrome's on any daemon. Version 7 (takeover drain): a `shutdown` from a newer bridge no longer exits at once. The daemon keeps its listener, endpoint files and both relays; calls in flight finish and return their real results; every new request except `subscribe` (and a second `shutdown`) is refused before it runs with kind `daemon_draining` and "the browser daemon is being replaced by a newer one; try again in a moment". When nothing is left in flight it writes `{"type":"daemon_closing"}` on every bridge socket (every request still unanswered there never ran), writes its leases to `leases.handoff.json` tagged with the shutdown's `takeoverNonce` (temp file + rename), removes its endpoint files, closes its listener and relays, and exits. There is no overall drain limit: each call in flight already has its own daemon-side deadline (the per-command watchdog, the fetch timeout, `await_engine`'s clamp). A v7 bridge refused `daemon_draining` (or told `daemon_closing`) waits for that socket to close, reconnects and sends the request again — safe for every request, `open_tab` included, because it never ran. An older bridge just sees the plain error. The daemon started for the takeover gets the same nonce (`BROWSER_AUTOMATION_MCP_TAKEOVER_NONCE`) and loads the handoff only if the nonces match; it deletes the file either way, and a cold start deletes it unread; a missing, partial or malformed file means no leases. A carried lease holds its tab only once its session resubscribes (bridge session ids survive reconnects); until then another session may claim the tab without `tab_leased`, which drops the carried lease. When a browser reports its tabs (Chrome on connect, an engine browser on confirmation) carried leases on tabs it no longer has are dropped. Version 8: the handoff also lists the browsers whose extension was connected to the old daemon (`browsers`). The new daemon treats each as having dropped at its boot, so until it reconnects a call for it waits for that connection within its own deadline, as in version 5, instead of being refused in the half second the takeover leaves the relays unserved. A browser that never comes back gives that call the usual `extension_disconnected` at its deadline, naming the takeover as the last disconnect. A cold start, a handoff from another takeover, a missing, partial or v7 handoff (which lists no browsers), any invalid entry in the list, or a browser it does not list waits for nothing and is refused as before; if the old daemon died mid-drain nothing is handed on. It applies from the first takeover a v8 daemon hands off.

- *Older versioned daemon* — a bridge that needs the newer protocol replaces it: one with a host browser id needs `DAEMON_PROTOCOL_VERSION`, a chrome-only bridge needs only `CHROME_ONLY_DAEMON_PROTOCOL` (1, since every later bump changed only host-browser behaviour) and keeps any versioned daemon, so a version bump does not restart the daemon every agent on the machine shares (and, for a pre-7 daemon, drop every session's leases) for bridges that need nothing new. The replacing bridge (`spawn.ts::replaceDaemon`): takes `daemon.lock` first unless another live bridge holds it (then it waits like any other bridge), so every bridge that loses its socket waits rather than respawning an old build; sends `shutdown` with a fresh takeover nonce (honoured only from a strictly newer subscribed bridge); waits for its own socket to that daemon to close — the end of the drain, or the daemon's death (then no handoff is written and calls still in flight fail as before) — with no polling and no time limit; unlinks the endpoint files and spawns its own daemon with the nonce. If the old daemon closed the socket but its port still listens, it restores the endpoint files, releases the lock and leaves it running. A refused shutdown falls back to the ordinary `ensureDaemon` wait. `daemon.lock` holds `<ms timestamp> <pid> <OS start time of that pid>`: a bridge of this build treats it as held exactly while that process runs with that start time (a reused pid has a later one), whatever its age, and releases it once its daemon is up; a lock with no known holder (an older bridge's bare timestamp) keeps the 30 s age rule, which older bridges apply to the leading timestamp.
- *Pre-version daemon* (answers subscribe with no version, has no shutdown request) — only a bridge with a host browser identity takes it over (`spawn.ts::takeOverPreVersionDaemon`). Proven first: it accepted our runtime-dir token and answered without a version. Then: take the lock, unlink the endpoint files, find the pid LISTENING on that TCP port from the OS (`netstat -ano` on Windows; `lsof`, or `ss` on Linux), require `--daemon` on its command line (PowerShell CIM / `/proc` / `ps`), terminate it, wait for the port to close, spawn, and journal `daemon_takeover` in `liveness.jsonl`. If any lookup or check fails it leaves the old daemon alone, restores the endpoint files, and the bridge refuses `browser:"engine"` with `daemon_outdated` until that daemon restarts.

### File tree

```
browser-automation-mcp/
├── src/
│   ├── index.ts              # Entry — dispatches --daemon vs bridge mode based on argv
│   ├── protocol.ts           # Wire types shared by daemon, bridge, extension (BridgeRequest, ExtCommand, etc.)
│   ├── test-exports.ts       # Re-exports a subset of internals for the test harness only
│   ├── daemon/
│   │   ├── server.ts         # Two WebSocket relays (chrome + engine) + bridge TCP server + per-browser command router + per-tab env routing + liveness journal + versioned shutdown
│   │   ├── browsers.ts       # Pure multi-browser helpers — browser keys, tab-id namespacing, reachability, auto rule, result/env id translation
│   │   ├── spawn.ts          # Race-safe daemon spawn (shared by startup + recovery) through a detached launcher (`--daemon-launch`) + daemon.lock (holder pid + OS start time) + replaceDaemon (older versioned, waits out the drain) + takeOverPreVersionDaemon
│   │   ├── takeover.ts       # OS lookups — listening pid by port, process command line, process start time (no dependencies)
│   │   ├── handoff.ts        # Takeover handoff file: leases and connected browsers across one takeover (nonce-tagged, atomic write, read-once)
│   │   ├── leases.ts         # TabLeaseManager — per-tab single-holder claim/release; carried (takeover) leases held once their session resubscribes
│   │   └── timeouts.ts       # Pure helper inferring per-command extension-RPC watchdog (wait_for honours its own timeout + 5s; fast action kinds — click/click_xy/draw/type/select_option/hover/scroll/press_key/drag/drop/resolve_ref — get a 10s budget; evaluate with an explicit timeout widens to timeout+5s; everything else gets 30s)
│   ├── bridge/
│   │   ├── mcp.ts            # MCP server entry (stdio + streamable-HTTP transports)
│   │   ├── meta.ts           # SERVER_INSTRUCTIONS string + BUILD_STAMP (injected by esbuild; logged to stderr at startup, kept out of instructions for prompt-cache stability)
│   │   ├── client.ts         # Daemon client over loopback TCP (one recover-and-resend on a lost connection, only for requests harmless to repeat)
│   │   ├── registry.ts       # Tool registration + per-session ref registry + settle plumbing + envelope helpers + per-tab environment stamping + automation-run surface member
│   │   ├── session.ts        # Per-bridge session state (lastSnapshotRefs, lastLeasedTab, isStale)
│   │   ├── other-tabs.ts     # What a result may say about a tab the call was not about (ids, flags, page kind)
│   │   ├── call.ts           # State of one tool call (its tab, environment, settle), kept apart from overlapping calls
│   │   ├── wake.ts           # Host browser wake on demand: which calls need it, the wake POST, the one start limit
│   │   └── tools/
│   │       ├── tabs.ts            # 8 tab tools (5 tab/lease + browser_activate_tab + browser_resize + browser_handle_dialog)
│   │       ├── observe.ts         # 3 observation tools (browser_snapshot, console, network)
│   │       ├── interact.ts        # 16 action tools (auto-snapshot + auto-settle wrapped)
│   │       ├── net.ts             # 2 lease-free privileged data primitives (browser_fetch, browser_cookies)
│   │       ├── capture.ts         # Unified-capture orchestrator — single source of truth for browser_snapshot and the auto-snapshot replay path
│   │       ├── save.ts            # save_to_path schema + resolvers (resolveSavePath image + resolveDownloadSavePath fetch-body offload, writeImage/writeBase64/writeText, getOutputsDir)
│   │       ├── visual.ts          # Annotation visual constants (badge color, font, sizing) — travel inside annotate_image payload
│   │       ├── containment.ts     # computeDrawStroke — containment-based parent-bbox suppression for annotated screenshots
│   │       └── coerce.ts          # Schema-input coercion helpers (coerceToArray, coerceBoolean, coerceLiteralNumber)
│   └── snapshot/
│       ├── prune.ts          # A11y tree pruner — keep-rules (document order), prose joining, cookie-collapse, row collapse
│       ├── distill.ts        # Lossless distillation — merges/unwraps redundant structure, never deletes a fact
│       ├── window.ts         # windowTree — the character budget: which nodes are shown, `from`, `find`, and where to continue
│       ├── roles.ts          # Shared role sets (interactive/nav/data/cell/table) — single source for prune.ts + distill.ts
│       ├── serialize.ts      # serializeTree + shared formatNodeFields/formatNodeIdentity — pruned tree → compact indented-text outline (payload.tree)
│       ├── seen.ts           # Which of the user's own typed text an outline or diff showed whole (gates replacing it)
│       ├── diff.ts           # diffTrees/serializeDiff — delta between two pruned trees (added/removed/changed) for the auto-snapshot path
│       └── ref.ts            # Ref-grammar chokepoint — parseRef/formatRef/compareRefs (bare-numeric main-frame refs + cross-origin fN:localId refs)
├── browser-extension/
│   ├── manifest.json         # MV3 — CRX key pinned for stable ID, alarms permission for keepalive
│   ├── background.js         # Service worker — WS client, chrome.* glue, settle observers, screenshot resize, engine-role integration
│   ├── engine-guard.js       # Engine-role fail-closed guard — claimable set, chrome API wrapping, host.json + host HTTP (self-contained, unit-tested)
│   ├── engine-role.js        # Role stub (`export default {}`) — a host application overwrites it in its own copy
│   ├── history.js            # browser_navigate_back target choice over CDP navigation history (self-contained, unit-tested)
│   ├── inject/
│   │   ├── helpers.js        # In-page a11y walker + interaction primitives (versioned via HELPERS_VERSION)
│   │   └── indicator.js      # In-page "agent is acting on this tab" indicator
│   ├── status.html           # Options page — live daemon-connection probe
│   └── status.js             # Probe script for status.html
└── scripts/
    ├── build.js              # esbuild → dist/index.js + dist/test-exports.mjs (injects __BUILD_STAMP__)
    ├── dump-session.js       # Dev helper — dumps the test-exports session state
    ├── harness/
    │   ├── capture-fixtures.mjs   # Driver — pulls captured trees from a live tab into scripts/harness/fixtures/
    │   └── snapshot-harness.mjs   # Replays fixtures through the pruner + serializer, compares against baseline/
    └── tests/
        ├── annotations.test.mjs       # Sweep test for tool annotation policy
        ├── daemon-routing.test.mjs    # Multi-browser routing, id namespacing, reach, versioned shutdown, replaceDaemon (incl. an old-build bridge reconnecting mid-replacement), the takeover drain (in-flight call finishes, new requests refused and resent once, the old daemon killed mid-drain), the nonce-tied handoff of leases and connected browsers, the pid + start-time lock, pre-version takeover with OS lookups (real daemons on ephemeral ports)
        ├── engine-guard.test.mjs      # Engine-role guard state machine (unconfirmed → confirmed, retries, refusal codes, API wrapping, host.json, user input seq, owner_viewing, text-taken check)
        ├── history.test.mjs           # browser_navigate_back target choice (previous entry, no earlier page, initial blank page skipped)
        ├── helpers-shared-focus.test.mjs # Page-side shared focus: save/restore, virtual focus, the refusals, trusted begin/end
        ├── coerce.test.mjs            # Schema coercion (stringified numbers/booleans/arrays)
        ├── envelope.test.mjs          # toolResult / toolError envelope shape (incl. mixed image+text content)
        ├── environment-contract.test.mjs # Black-box env-field contract (event stamping on success+error, consume-once, targetless upload validation, snapshot NOTE leads)
        ├── net-contract.test.mjs      # Black-box contract for the lease-free data primitives (browser_fetch schema bounds + save-offload preview/truncated/boundary/fetchError; browser_cookies url|domain requirement + wire filter)
        ├── evaluate.test.mjs          # browser_evaluate primitive-wrap (Issue #2 regression)
        ├── click_xy.test.mjs         # browser_click_xy + trusted-click/press_key bridge wiring (coord forwarding, viewport bounds check, ref→centre resolution, trusted-flag passthrough)
        ├── draw.test.mjs             # browser_draw bridge wiring (point-list forwarding, per-point viewport bounds check, best-effort when no viewport)
        ├── drag.test.mjs              # browser_drag bridge wiring (single drag ExtCommand, mechanism passthrough, target-ref validation)
        ├── drop.test.mjs              # browser_drop bridge wiring (file-payload read + drop ExtCommand, missing-file rejection)
        ├── handle_dialog.test.mjs     # browser_handle_dialog bridge wiring (arm/clear forwards, default lifetime, xor validation, leased-tab fallback)
        ├── fill_form.test.mjs         # browser_fill_form bridge-side batching (type/select_option/click sequencing, default kind, value validation)
        ├── fingerprint.test.mjs       # Build fingerprint substituted at bundle time + kept OUT of SERVER_INSTRUCTIONS
        ├── prune.test.mjs             # Pruner keep-rules, document order, prose joining, viewport filter, table/row collapse, occluded passthrough
        ├── window.test.mjs            # Character budget: document-order cut, gapless continuation, oversized nodes, find, table row counts
        ├── user-text-seen.test.mjs    # Real page helpers + bridge capture: user text is replaceable only once shown whole
        ├── fake-page.mjs              # Fake DOM the page-side helper tests share
        ├── distill.test.mjs           # Lossless distillation rules (text merge, restatement drop, wrapper unwrap, fact-immunity, idempotence)
        ├── ref.test.mjs              # Ref-grammar chokepoint (parseRef/formatRef round-trip, compareRefs (frameId,localId) tuple order, NaN-safety)
        ├── registry.test.mjs          # populateRefs + resolveRef (no-snapshot / fresh-miss / non-evicting / liveness-probe paths)
        ├── replay.test.mjs            # replaySnapshot — visual params replayed; per-call params never replayed
        ├── other-tab-secrets.test.mjs # End to end (real bridge + daemon, fake extension): no tool result shows another tab's secrets
        ├── other-tabs.test.mjs        # The result and event cuts behind it
        ├── resize.test.mjs            # browser_resize bridge wiring (forwards resize ExtCommand, leased-tab fallback)
        ├── serialize.test.mjs         # serializeTree compact-outline grammar (flags, value, values-collapse, escaping, nesting)
        ├── diff.test.mjs              # serializeDiff — added/removed/changed classification + Δ-header grammar + numeric-ref sort
        ├── save.test.mjs              # save_to_path resolver (outputs_dir precedence, traversal rejection, non-fatal errors)
        ├── save-retention.test.mjs    # auto-saved file pruning (age, count cap, name scope, write-path hook)
        ├── snapshot-capture.test.mjs  # runUnifiedCapture — snapshot_capture + annotate_image two-hop topology
        ├── containment.test.mjs       # computeDrawStroke — containment-based parent stroke suppression
        ├── timeout.test.mjs           # inferExtTimeout — per-command watchdog inference
        └── visual.test.mjs            # VISUAL_CONSTANTS shape — every key the extension's annotate handler reads
```

## Snapshot model

`browser_snapshot` returns a pruned accessibility tree with stable numeric `ref` IDs (stable across snapshots — see [Ref registry](#ref-registry)). Action tools target elements by `ref`. The pipeline (`src/snapshot/prune.ts` + `distill.ts`) is fact-preserving and fully deterministic — keep-rules in document order, lossless distillation, then a character budget (`window.ts`) that says what it left out; there is no salience scoring or ranking anywhere:

**Output format (compact indented outline).** The tree ships as text, not nested JSON — `src/snapshot/serialize.ts::serializeTree` renders one line per node, two spaces per depth:

```text
- WebArea "Artificial intelligence - Wikipedia" [ref=1]
  - searchbox "Search Wikipedia" [ref=22]
  - button "Search" [ref=24]
  - checkbox "Subscribe" [ref=31] [checked]
  - textbox "Email" [ref=33] = "a@b.com"
  - row [ref=288] values: "Machine learning", "Symbolic", "Deep learning"
  - button "Play" [ref=310] [occluded]
  - table "Countries" [ref=400] (showing 12 of 195 rows)
```

Grammar: `{indent}- {role}[ "{name}"][ [ref={N}]][ = "{value}"][ flags…][ values: …][ (showing X of Y rows)]`. State flags render in order `[checked]`/`[mixed]` → `[selected]` → `[disabled]` → `[occluded]` → `[level=N]` (`[occluded]` = another layer covers the element at its centre — still in the DOM, likely not what the user sees). A collapsed row's `values:` hold one slot per cell in header order — empty cells keep their `""` slot so values align positionally with the header row. Names/values are whitespace-collapsed with embedded `"` escaped; the synthetic multi-root sentinel (`ref "0"`) prints no `[ref]` tag. The outline lands in `payload.tree` (string); structured counts go to `payload.meta`. A field over 1,000 characters is cut and says so outside its quotes, `"…" (+N chars)`; `scope` to its ref shows it whole. The pipeline rules below decide WHICH nodes appear; the serializer only changes how they're rendered:

- **Keep the whole semantic tree, in document order** — `standard` mode admits everything interactive/navigational/data-bearing, table structure (`table`/`grid`/`treegrid` + cell roles, kept even unnamed so row values stay aligned), PLUS any **named** node, including named landmarks/containers (`region`/`main`/`navigation`/`list`/`group` with an aria-label) that wrap and structure the page. Only **unnamed** structural nodes are dropped from `standard`; `detail:"full"` returns the complete tree. Kept nodes appear in DFS preorder — nothing is reordered.
- **Page text, once** — each run of prose is a `text` node where it stands, with a ref that acts on the element holding it. Text a control, heading or label is already named with is not repeated. Password values show as dots.
- **Spans same-origin frames + shadow DOM** — the walk descends **open shadow roots** (surfacing web components like UI5 buttons) and **same-origin child iframes** (Storyline/SCORM courseware, embedded SPAs), splicing their subtrees in with rects offset-accumulated to top-viewport coordinates, so every node — wherever it lives — earns a normal bare-numeric `ref`. A **cross-origin** iframe can't be DOM-traversed from the main realm, so by default it appears as a single `- iframe "<url>" [cross-origin frame — not descended]` leaf; `meta.frames` lists every child frame and whether each was descended. Pass `includeCrossOriginFrames:true` to **descend** it — the snapshot injects the walk into the frame's own realm and splices its subtree in with frame-qualified `fN:localId` refs (e.g. `f1:7`) you click/type like any other ref (the leaf then reads `[cross-origin frame — descended]`). Opt-in (extra per-frame injection) and replayed on auto-snapshots until set false.
- **Occlusion is a fact, not a filter** — an interactive element occluded at its own centre by another layer (a ghost stale-slide control kept mounted under the live one) is flagged `[occluded]` in the outline and diff-tracked (`~ … occluded: false → true`). It never affects inclusion or position.
- **Lossless distillation** (`src/snapshot/distill.ts`) — the tree is compacted without deleting any fact: adjacent plain-text leaves of one block merge, leaf text/wrappers that merely restate their parent's name drop, nameless childless images/cells drop, and single-child unnamed fact-free wrappers unwrap. Any node carrying a fact (value/state flags/values/occluded/frame markers, or an interactive/nav/data role) is untouchable. Idempotent by construction.
- **Table-row collapse** — a `row` whose kept cells are all simple (plain-text content, no links/buttons/inputs) emits `values: "a", "b", ""` — one slot per cell in header order — instead of nested children. One interactive descendant keeps the whole row expanded so its refs stay targetable. A partially-shown table gets `(showing X of Y rows)`. The root of a `scope` call never collapses (drilling into a row must show its cells).
- **One character budget** (`src/snapshot/window.ts`) — the outline stops at `maxChars` in document order and a `NOTE:` gives the ref to continue `from`; reading on covers every node exactly once. A single node too large for the budget is cut, and the `NOTE:` says how to read it whole; when its ancestors alone would fill the budget, the furthest are left out and counted. Every ref on the page stays actable, shown or not.
- **Lines of text have refs** — a `text` ref can be scoped to or read on `from`, and an ordinary click or type on it acts on the element holding it. It has no rect, so a trusted click on one is refused with the alternatives.
- **Cookie-banner collapse** — OneTrust / Cookiebot / Quantcast-style consent banners (`position:fixed` + name matching `/cookie|consent|gdpr|privacy preference/i`) collapse to a single placeholder node. The agent can still dismiss the banner by clicking the placeholder.
- **A11y-hidden filtering** — subtrees with `aria-hidden="true"` or `inert` are pruned entirely.
- **Drill-down and offload levers** — `find:"text"` jumps to matching nodes anywhere on the page; `scope:"<ref>"` re-roots the snapshot at one subtree (per-call, never replayed, never disturbs the diff baseline); `save_tree_to_path` writes the full uncapped outline to disk with refs that stay actable.

**Diff snapshots (auto-snapshot path).** An explicit `browser_snapshot` always returns the full outline above. But after an action, the auto-refresh snapshot returns only **what changed** since the previous snapshot of that tab — refs are stable and non-evicting (see [Ref registry](#ref-registry)), so a ref present in both the prior and new pruned tree is the same element. `src/snapshot/diff.ts::serializeDiff` flattens both trees by ref, classifies each as added / removed / changed, and renders the same node-line grammar with `+`/`-`/`~` markers under a one-line header:

```text
Δ 1 added, 1 removed, 2 changed
+ button "Save" [ref=12]
- link "Cancel" [ref=8]
~ textbox "Email" [ref=5] value: (none) → "a@b.com"
~ checkbox "Subscribe" [ref=31] checked: false → true
```

Added/removed lines carry the node's full fields; a changed line carries the identity lead plus `field: old → new` transitions (including `occluded: false → true` when a layer slides over an element; `rowsShown` counts are deliberately not diff-tracked). An action that moved nothing returns `Δ no changes`. The prior tree is stored per tab (`session.lastPrunedTree`) and refreshed on every snapshot — except a `scope`d one, which never disturbs the baseline — so each action's diff reflects only that action's delta. The diff falls back to a full outline when there's no prior snapshot of the tab, when the prior is from a different tab (page-side ref ids are per-tab), or when the diff would be larger than the full tree (a full-page navigation turns over every ref) or than `maxChars`. If the full tree does not fit either, the page is shown from the earliest change, and a NOTE gives the counts and the first added, changed and removed refs. `payload.meta.mode` is `"diff"` or `"full"` so the agent always knows which it received; re-call `browser_snapshot` for the whole tree at any time.

## Settle protocol

Action tools observe the page for a state delta before returning, so same-tick re-fires return only after the page has shown the action took effect. Tune via the `wait_for_settle` arg:

| Value              | Meaning                                                          |
| ------------------ | ---------------------------------------------------------------- |
| `"dom"` (default)  | Wait for the first DOM mutation, or `settle_timeout` ms          |
| `"network"`        | Wait for the first network request, or timeout                   |
| `"selector:<css>"` | Wait until the named CSS selector appears, or timeout            |
| `"none"`           | Return immediately; no settle wait                               |

Every action response includes `settled: { via, elapsedMs }`. This is what prevents the "click looked like a no-op so I fired it again" failure mode.

## Ref registry

Refs are **stable and non-evicting**. Page-side, a given element keeps ONE id across every walk (a persistent `WeakMap<Element,id>` in `helpers.js` that is never reset per snapshot; the reverse map holds `WeakRef`s so detached nodes stay garbage-collectable). A ref resolves for as long as its element stays attached to the DOM — even if a later snapshot dropped it (pruner cap, scrolled out of view, hidden).

Bridge-side, two structures back this:

- **`lastSnapshotRefs`** — just the latest snapshot's refs (the fast-path "definitely current" set; also the annotation hop's rect source).
- **`refRegistry`** — a cumulative merge of every snapshot of the current tab (reset only when the snapshot tab changes, since page-side ids are per-tab). This is what makes resolution non-evicting and backs the nearby-refs error listing.

`execOnLeasedTab` validates a ref before the action hop: an **unknown** (never-minted) ref fails fast with a nearby-refs error; a **known** ref that isn't freshly-current — carried forward from an earlier snapshot, or any ref after an action flipped `isStale=true` — is confirmed live via a cheap read-only `resolve_ref` probe, so a **genuinely-removed** element returns a "no longer exists" nearby-refs error instead of firing a silent no-op. `isStale` no longer invalidates refs wholesale; it only forces that liveness probe. The auto-snapshot after each action refreshes `lastSnapshotRefs`, so the common case stays on the fast path.

## Lease model

```
A: browser_open_tab https://example.com         → lease auto-claimed by A
B: browser_list_tabs                             → sees A's lease on the tab
B: browser_switch_tab tabId=42                   → error: tab_leased by A
B: browser_switch_tab tabId=42 force=true reason="urgent task"
                                                 → claim succeeds; A's next call gets lease_required
```

`browser_release_tab` (no `tabId`) releases all of this session's leases — fastest way to hand over.

`browser_list_tabs` annotates each tab's `leasedBy` with `byCurrentSession: boolean` so the agent doesn't have to parse the `agentLabel` string.

`browser_switch_tab` and `browser_open_tab` both return `previousActiveTab: { id } | null` — the user's foreground tab at the moment of the call. Purely informational (we never activate the new tab).

`browser_open_tab` also returns `navigated: boolean` plus the actually-loaded URL/title — so the agent can detect when a `/c/<chat-id>` URL was caught by a SPA root and dropped to the index.

**The lease owns the debugger session.** Claiming a tab eagerly attaches `chrome.debugger` (fail-soft — a blocked attach becomes a standing `attachBlocked` state rather than a failed claim) and holds it until release, so the debugger infobar appears once per lease instead of flickering per action, and page-driven dialogs are always answerable. Releasing detaches promptly. The ~180 s idle detach survives only as an orphan net for tabs left attached with no lease (e.g. after a daemon crash).

**Popups auto-join the session.** When a page the agent is driving opens a new tab (`target="_blank"`, `window.open`) that arrives focused, the extension restores the user's previously-active tab (the one sanctioned *restorative* activation — the agent still never *acquires* focus), reports a `{kind:"popup"}` event on the opener's next response, and the daemon auto-claims the popup's lease for the same session — so the agent can immediately snapshot and drive it. A popup that opens into a **new window** can't be un-raised (Chrome offers no restore for window creation); the event still reports it.

#### Other tabs' details

Titles, addresses and error texts can hold a sign-in code or token in any form and any part, the host included, and a tool result stays in the agent's transcript. So a result never passes on text from a tab the call did not ask to read, and nothing tries to judge which text is safe (`src/bridge/other-tabs.ts`):

- `browser_list_tabs` shows no title or address, for tabs the session holds too. `page` is one of five fixed words told by the address scheme: `web`, `browser` (`about:`, `chrome:`), `extension`, `file` or `other`.
- To find a tab, use `query`: it matches the full address and title, so the ids returned are the tabs that match. To read one, claim it and call `browser_snapshot`.
- `previousActiveTab` is the id alone, and `previousActiveTabError` is a fixed text.
- A popup event gives the new tab's id only. The popup is leased to the session, so a snapshot shows what it is.
- `surface` names no page, not even the tab acted on: acting on a tab, such as putting the user's own back in front, is not asking to read it.
- An action's auto-snapshot and `environment` are of the tab that call acted on. Calls in one session can overlap, so each keeps its own (`src/bridge/call.ts`), and an omitted `tabId` means the current tab as it was when the call started.
- Errors about an unknown ref list nearby ref ids without their names, because the refs may be of a tab since released.

What the agent asks for directly is not cut: the page it opens, navigates or snapshots, `browser_evaluate`, `browser_fetch`, `browser_cookies`, network and console logs.

## Environment awareness

Every tool response can carry an `environment` field reporting what happened in the browser around the command — things the page did that no return value would otherwise surface. Lean by design: no env activity → no field.

```jsonc
{
  "clicked": "5",
  "settled": { "via": "dom", "elapsedMs": 43 },
  "environment": {
    "tabId": 42,
    "events": [
      { "kind": "dialog", "type": "confirm", "message": "Delete this item?", "disposition": "dismiss", "wasArmed": false }
    ],
    "fileChooser": { "mode": "selectSingle" }
  }
}
```

Two kinds of state, with different lifetimes:

- **Events** (`events[]`) — things that *happened*: a dialog auto-answered (`kind:"dialog"` — type, message, the disposition used, and whether it was armed or the safe-default), a popup opened (`kind:"popup"` — new tab id, whether focus was restored and the lease claimed). Reported **once** on the next tool response for that tab, then drained.
- **Standing states** — things that *are*: `fileChooser` (an intercepted file chooser is waiting — fulfil with targetless `browser_upload`), `attachBlocked` (the debugger can't attach — includes the error and any conflicting extension origins; `browser_evaluate` transparently falls back to a MAIN-world script). Re-stamped on **every** response until the condition clears.

The field appears on success *and* error envelopes (a command can fail *because* of what env reports), is per-tab (multi-tab work returns an array of per-tab reports), and dies with the lease — a new lease never inherits a prior session's env state. Standing modal conditions (`fileChooser`, `attachBlocked`, a DOM/ARIA modal or open native dialog in the tree) also lead the next snapshot outline as `NOTE:` lines, so they're visible even if you skipped reading `environment`.

## Recovery

### Daemon recovery

The bridge holds the daemon endpoint in memory but lazily re-resolves it on socket close — the next tool call respawns the daemon via the same `daemon.lock`-protected path used at startup. Concurrent bridges race-share the spawn; exactly one new daemon process results.

`src/daemon/spawn.ts` auto-selects between two re-exec modes:

- **Entry on disk** (dev / standalone, `node dist/index.js`) — re-exec `process.execPath <entry> --daemon` directly.
- **Entry not on disk** (compiled host mode, source runs from memory) — re-enter via the host dispatcher as `<MCP_HOST_DISPATCHER> run-mcp browser-automation-mcp --daemon`. `MCP_HOST_DISPATCHER` is injected by the host on every spawned MCP child (a plain executable path, or a JSON argv prefix when it starts with `[`); its absence here is fatal.

Either way the bridge runs that command with `--daemon-launch` instead (`spawn.ts::spawnDaemon`): a launcher that starts the same command with `--daemon`, detached and hidden (`windowsHide`, no console window on Windows; its own session on POSIX), and exits once the daemon is running (`spawn.ts::launchDaemon`). The daemon's parent is then a dead process — POSIX reparents it to init, which reaps it; on Windows no parent-pid walk from the bridge reaches it — and the bridge reaps the launcher. The daemon gets the bridge's env (runtime dir; the takeover nonce only for a takeover) and `daemon.log` as stdout/stderr, as before. A launcher that cannot start the daemon exits 1 with the reason in `daemon.log` and the bridge logs the nonzero exit; the bridge's endpoint wait still decides (`daemon did not write endpoint`).

Lease state lives only in the daemon's memory and is lost on respawn (a protocol 7 takeover drain hands it on to the replacing daemon — see Daemon versioning). The next tool call on a previously-leased tab returns `lease_required` — the agent re-claims via `browser_switch_tab`. In-flight requests at the moment the daemon dies fail fast with `daemon connection lost` rather than hanging.

### Extension recovery

The MV3 service worker idle-dies after ~30s of inactivity. A `chrome.alarms` keepalive heartbeat fires every 24s to stay under that threshold — without it the first call after even brief idle would return `extension not connected` even though everything is healthy.

If the SW wakes mid-call, the bridge transparently retries once after ~500 ms on `extension not connected` errors. If the retry also fails, the error propagates with `recovery` and `hint` fields carrying `"extension not connected — reload the Browser Automation Bridge extension on the extensions page of the user's browser (chrome://extensions, or edge://extensions in Edge)"`, enriched with the last observed disconnect cause and its age (e.g. `last disconnect 3m ago: code 1001`) so a wedged state is diagnosable without log access. The same hint covers user-initiated states (extension manually disabled on the browser's extensions page). Nothing is connected when the hint is sent, so it cannot name the browser's brand and gives both common pages.

### Liveness journal

The daemon appends connectivity milestones to `liveness.jsonl` in the runtime dir (size-capped ~512 KB, rotates once to `.1`): daemon boot, extension WebSocket open/close (with close code + reason, including the deliberate `4002` same-extension replacement), the extension's `hello` (version + service-worker start time), bridge subscribe/close (with the leases released), the daemon's own exit when its last bridge leaves (`daemon_exit`), and per-command extension timeouts. When an agent reports intermittent dropouts, this journal is the first thing to read — it distinguishes SW idle-death churn from daemon restarts from genuine extension crashes.

## Response format

Tool responses are lean single-line JSON. List-style tools (`browser_list_tabs`, `browser_console_messages`, `browser_network_requests`) wrap their results as `{ count, items, ... }`. Errors carry structured fields — null/undefined keys are stripped.

### Automation-run surface member (reserved first member)

Every tool result's JSON object — success **and** error — begins with a reserved `surface` member. A host UI reads it to coalesce consecutive browser-automation tool calls into one human-readable "automation run" bubble ("Working in the browser · Snapshot…"). The contract is server-name-agnostic: a server opts in purely by emitting this member. It rides in-band as the **first member of the object** because the Claude Agent SDK drops result-level `_meta`/`structuredContent`, so the result's text content is the only channel that survives.

```jsonc
{
  "surface": {
    "kind": "automation",          // always "automation"
    "app": "the browser",          // always this: a result does not say which browser or brand ran it
    "action": "snapshot",          // static per tool: navigate | click | type | scroll |
                                   //   key | snapshot | tab | upload | wait | other
    "screenshot": "C:\\...\\shot.jpg" // absolute path, ONLY when save_to_path wrote a file
  },
  // …the existing payload follows…
}
```

- `action` is fixed per tool definition (owned by the host application that consumes the surface; the MCP mirrors those literals).
- The contract's optional `target` and `title` are never sent ([Other tabs' details](#other-tabs-details)).
- `screenshot` is the absolute file path (never a data URL) and appears only when `save_to_path` actually wrote a file.
- Optional keys are omitted rather than sent null/empty. When a payload is a primitive or array, it is wrapped under `result` so the `surface` member always leads an object.

**Success (action tool with auto-snapshot):**

```jsonc
{
  "clicked": "5",
  "settled": { "via": "dom", "elapsedMs": 43 },
  // An action's auto-snapshot returns a DIFF of what changed since the prior
  // snapshot (meta.mode "diff") — tree is the compact change outline. An
  // explicit browser_snapshot returns the full tree (meta.mode "full").
  "snapshot": {
    "tree": "Δ 1 added, 0 removed, 1 changed\n+ alert \"Saved\" [ref=40]\n~ textbox \"Email\" [ref=7] value: (none) → \"a@b.com\"",
    "meta": { "total_candidates": 42, "mode": "diff" }
  }
}
```

**Success (list-style tool):**

```json
{
  "count": 20,
  "items": [...],
  "truncated": true,
  "next_cursor": "abc123"
}
```

**Success (primitive from `browser_evaluate`):**

```json
{ "surface": { "kind": "automation", "app": "the browser", "action": "other" }, "result": "https://example.com/page" }
```

The wrapper detects primitives and arrays and wraps them under `result` rather than spreading (spreading `"abc"` produces `{0:"a",1:"b",2:"c"}`) — and this wrap is also what lets the reserved `surface` member lead an object even when the payload is a bare string.

### Mixed-content envelope (snapshot + screenshot tools)

When `browser_snapshot(screenshot:"annotated"|"raw")` returns an image (or an action's auto-snapshot does, while screenshot mode is on), the MCP response carries a two-block `content` array: a native MCP image block at index 0, then a JSON text block at index 1. Image-first ordering is deliberate — Anthropic vision attends to images that precede related text. The text block never duplicates the image bytes; the bytes live exclusively in the image block.

```jsonc
{
  "content": [
    { "type": "image", "data": "<base64>", "mimeType": "image/jpeg" },
    { "type": "text", "text": "{\"format\":\"jpeg\",\"resizedTo\":{\"width\":1280,\"height\":720},\"savedTo\":\"...\",\"tree\":\"- WebArea \\\"...\\\" [ref=1]\\n  ...\",\"meta\":{...}}" }
  ]
}
```

Text payload fields when a screenshot is returned:

- `format` — `"jpeg"` or `"png"`.
- `resizedTo` — present only when `maxWidth` downscaled the capture; `{width, height}` in pixels.
- `savedTo` — absolute path written, present when `save_to_path` was set and the write succeeded.
- `annotateError` — the ref badges could not be drawn; the plain picture and the tree are still returned.
- `saveError` — non-fatal save failure message, present when `save_to_path` was set but the write failed (the image still returns inline).
- `tree` — the pruned a11y tree as a **compact indented-text outline** (a string) on `browser_snapshot`, or a **compact change diff** on the action auto-snapshot. See [Snapshot model](#snapshot-model) for both grammars.
- `meta` — structured pruner metadata (`total_candidates`, `mode` (`"diff"`|`"full"`), optional `truncated` / `matches` / `notice` / `scope` / `frames` / `modal`), split out from the tree.
- `treeSavedTo` / `treeSaveError` — absolute path of the full uncapped outline written by `save_tree_to_path` (or its non-fatal failure message; the snapshot still returns inline).

Action tools follow the same envelope: when an auto-snapshot returns an image (screenshot mode is on), the action's response includes the image block at index 0 and its JSON text (`{clicked, settled, snapshot:{...}}`) at index 1.

### Save to disk (`save_to_path`)

`save_to_path` is available on `browser_snapshot`. Semantics:

- `false` (default) — return inline only, no disk write. Inline format: JPEG.
- `true` — auto-name `<outputs_dir>/screenshot_<tabId>_<unixms>.jpg` → JPEG.
- string ending in `.png` → PNG.
- string ending in `.jpg`/`.jpeg` → JPEG.
- any other extension is rejected at schema-validation time with an actionable error.

Relative string paths resolve under `outputs_dir`; absolute paths are allowed; any `..` segment is rejected with a non-fatal `saveError` (image still returns inline).

**The file extension drives the image format** — there is no separate `format` parameter. This avoids the silent "`.jpg` extension with PNG bytes" mismatch.

`outputs_dir` resolution order:

1. `BROWSER_AUTOMATION_MCP_OUTPUTS_DIR` env var (highest priority).
2. `<BROWSER_AUTOMATION_MCP_RUNTIME_DIR>/outputs/` when the runtime dir env var is set.
3. `<cwd>/outputs/browser/` as the final fallback — a host that starts the server in its own folder keeps saves in this package's git-ignored `outputs/`.

**Retention.** Each auto-named save (`save_to_path:true`, `save_tree_to_path:true`, `browser_fetch` `save_to_path:true`) prunes the auto-named files directly in `outputs_dir`: those older than 7 days, then the oldest beyond the 200 newest (modification time, name as tie-break). Scope is by name: only files named in the auto-namer formats (`screenshot_<tab>_<ms>.jpg`, `tree_<tab>_<ms>.txt`, `fetch_<ms>.txt|.bin`) are considered, and all kinds share the one cap. Any other name, subdirectories, and the file just saved are never deleted, so pass a different name to keep a save. Pruning errors are logged, never fatal. Limits are the `AUTO_SAVED_MAX_AGE_MS` / `AUTO_SAVED_MAX_FILES` constants in `src/bridge/tools/save.ts`.

To redirect saves, set `BROWSER_AUTOMATION_MCP_OUTPUTS_DIR` in the host's `.mcp.json` `env` block. Example:

```json
{
  "mcpServers": {
    "browser-automation": {
      "command": "node",
      "args": ["path/to/dist/index.js"],
      "env": {
        "BROWSER_AUTOMATION_MCP_OUTPUTS_DIR": "/path/to/host-project/outputs/browser"
      }
    }
  }
}
```

Save errors are non-fatal — the image still returns inline; the failure surfaces in the text payload as `saveError`. `save_to_path` is NEVER replayed on auto-snapshot, so a one-off save never accidentally fills the disk over a long session.

**Error (lease):**

```json
{
  "error": "tab_leased",
  "leasedBy": "agent-alice",
  "since": "2026-05-16T11:48:23.000Z",
  "hint": "tab 42 is leased by another session; call browser_switch_tab again with force:true and reason:\"…\" to revoke"
}
```

**Error (extension disconnected):**

```json
{
  "error": "extension not connected",
  "kind": "extension_disconnected",
  "recovery": "extension not connected — reload the Browser Automation Bridge extension on the extensions page of the user's browser (chrome://extensions, or edge://extensions in Edge)",
  "hint": "extension not connected — reload the Browser Automation Bridge extension on the extensions page of the user's browser (chrome://extensions, or edge://extensions in Edge)"
}
```

The hint is a single universal string — the same message covers SW idle-death, user-initiated disable, and any other disconnect state. The bridge's transparent retry handles the cold-wake case; if the retry also fails, the agent surfaces this message and the user reloads the extension on their browser's extensions page.

## Environment variables

| Variable                              | Default                                                       | Description                                                                                  |
| ------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `MCP_TRANSPORT`                       | `stdio`                                                       | `stdio` or `http`. HTTP mode binds a streamable-HTTP server.                                 |
| `MCP_HTTP_HOST`                       | `127.0.0.1`                                                   | Host for HTTP transport.                                                                     |
| `MCP_HTTP_PORT`                       | (required for http)                                           | Port for HTTP transport.                                                                     |
| `BROWSER_AUTOMATION_MCP_RUNTIME_DIR`  | OS state dir (see below)                                      | Override runtime-files location (`daemon.port`, `daemon.log`, `subscribe.token`).            |
| `BROWSER_AUTOMATION_MCP_OUTPUTS_DIR`  | `<runtime_dir>/outputs/` then `<cwd>/outputs/browser/`        | Override where `save_to_path` writes screenshots. Takes priority over the runtime-dir / cwd fallbacks. |
| `BROWSER_AUTOMATION_MCP_RELAY_PORT`   | `9223`                                                        | Override the daemon ↔ extension WebSocket port. **Also update the chrome URL in `daemonUrl()` in `browser-extension/background.js` if you change this** — the unpacked extension cannot read process env vars. |
| `BROWSER_AUTOMATION_MCP_ENGINE_RELAY_PORT` | `9224`                                                   | Daemon: port host-browser extensions dial (`?browser=engine:<hostBrowserId>`). The host writes the same port into its copy's `host.json` (`relayPort`). |
| `BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID` | —                                                          | Bridge only: the host browser identity, unlocking `engine:<id>` and the two-browser server instructions. Absent = the user's Chrome only. |
| `BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER` | `auto`                                                    | Bridge only: where a `browser_open_tab` that names no `browser` goes — `auto` (the user's browser while connected, else the host browser), `user` (the user's own browser; never falls back, fails plainly when it is not connected) or `engine` (needs a host browser id). Any other value stops the bridge at startup with a plain error. |
| `BROWSER_AUTOMATION_MCP_HOST_WAKE_URL` | —                                                            | Bridge only, with a host browser id: the host's loopback http(s) route that starts its browser on demand (see *Host browser contract*, Wake). Absent = never woken. |
| `BROWSER_EXTENSION_TAB_GROUP_LABEL`   | `Automation`                                                  | Brand prefix used in the Chrome tab-group title when an agent claims a tab (e.g. `"Acme — Alice"`). Daemon reads at startup and stamps it onto every `IndicatorState`, so the same generic MCP can ship under host-specific branding without forking the extension. |
| `MCP_HOST_DISPATCHER`                 | (injected by host)                                            | Host's MCP dispatcher — a plain executable path or a JSON argv prefix (leading `[`) — used for daemon re-exec when the entry isn't on disk. |

Default runtime dir per OS:

- Windows: `%LOCALAPPDATA%\browser-automation-mcp\`
- Linux: `$XDG_STATE_HOME/browser-automation-mcp/` (or `~/.local/state/browser-automation-mcp/`)
- macOS: `~/Library/Application Support/browser-automation-mcp/`

`.runtime/` next to the bundle is a last-resort fallback for smoke tests.

## Tests

```bash
npm test                   # node --test scripts/tests/*.test.mjs
npm run dev                # esbuild watch mode (main bundle only)
```

The test harness imports from `dist/test-exports.mjs`, so run `npm run build` once before `npm test`. Tests cover the pruner (named landmarks, prose joining, viewport filter, `total_candidates`), the character budget (`window.test.mjs`), page text and password masking in the in-page walk (`helpers-text.test.mjs`), the ref registry (non-evicting resolution, tab-change reset, and the `resolve_ref` liveness probe in `execOnLeasedTab`), envelope shape (including the mixed image+text content array), schema coercion, build fingerprint, annotation policy, daemon watchdog inference, the `browser_evaluate` primitive-wrap regression, the unified-capture two-hop topology (`snapshot_capture` + `annotate_image`), the tri-state screenshot mode (`"off"` → no image, `"annotated"` → 2 hops, `"raw"` → 1 hop with raw bytes, plus defense-in-depth for `"annotated"` + `withTree:false`), the annotation scale formula (`scaleX = imgW / cssViewport.w`, pixel-accurate across the DPR × maxWidth matrix), `save_to_path` resolution (format-from-extension inference, unknown-extension rejection, outputs_dir precedence, traversal rejection, non-fatal save errors), `replaySnapshot` (visual params replayed; `save_to_path` never replayed), `computeDrawStroke` (containment-based parent-bbox suppression), the visual-constants contract, the compact-outline serializer (`serialize.test.mjs` — grammar shape and content: flags, value, values-collapse, whitespace-collapse, quote-escape, nesting, synthetic-root, field cuts) and the `NOTE:` lines (`snapshot-capture.test.mjs`), and the diff serializer (`diff.test.mjs` — added/removed/changed classification, `Δ`-header counts, multi-field transitions, no-changes case, synthetic-root skip, numeric-ref sort) plus its auto-snapshot integration (`replay.test.mjs` — diff on the second snapshot of a tab, full fallback when there's no prior / a cross-tab prior / an oversized diff, and explicit-snapshot-always-full), and the CP6 parity tools (`fill_form.test.mjs` — bridge-side type/select_option/click sequencing, default kind, value validation; `resize.test.mjs` — resize ExtCommand forwarding + leased-tab fallback), and the CP7 drag-and-drop parity tools (`drag.test.mjs` — single `drag` ExtCommand forwarding, mechanism passthrough, target-ref validation; `drop.test.mjs` — file-payload read off disk + `drop` ExtCommand forwarding, missing-file rejection), and the CP8 dialog parity tool (`handle_dialog.test.mjs` — arm forwards a single `handle_dialog` ExtCommand carrying disposition/promptText/lifetime, clear forwards `{clear:true}`, default lifetime is `"one_shot"`, xor validation rejects both/neither before any daemon hop, leased-tab fallback when `tabId` is omitted, sticky-lifetime passthrough, promptText-on-dismiss permissive forwarding), and the CP9 fast-action timeout policy (`timeout.test.mjs` — synthetic-event action kinds — click/type/select_option/hover/scroll/press_key/drag/drop/resolve_ref — get the 10 s budget; navigate/evaluate/upload/snapshot_capture/CDP-glue commands stay on the 30 s default; wait_for still adds the 5 s buffer to the caller timeout), and the trusted CDP coordinate-input tools (`click_xy.test.mjs` — `browser_click_xy` coordinate forwarding, the last-snapshot viewport bounds check with its actionable error, best-effort pass-through when no viewport is known yet, `browser_click(trusted:true)` ref→rect-centre resolution into a `click_xy` command, the rect-less-ref error, and `browser_press_key(trusted)` flag passthrough; `draw.test.mjs` — `browser_draw` point-list forwarding and per-point bounds check), and the ref-grammar chokepoint (`ref.test.mjs` — `parseRef`/`formatRef` round-trip for bare-numeric main-frame refs and cross-origin `fN:localId` refs, and `compareRefs`'s NaN-safe (frameId, localId) tuple order; `diff.test.mjs` also pins that the diff serializer sorts mixed main-frame + `fN:` refs deterministically), and the Phase 4b cross-origin descent surface (`serialize.test.mjs`/`prune.test.mjs` — the `frameDescended` field passes through the pruner without leaking `crossOrigin`, the spliced `fN:` child survives, and the serializer renders `[cross-origin frame — descended]` with `crossOrigin` taking precedence if both are stale-set; `replay.test.mjs` — `includeCrossOriginFrames` is replayed onto the auto-snapshot `snapshot_capture` hop and stays off unless opted in), and the environment-awareness contract (`environment-contract.test.mjs` — black-box against the behavioural invariants: env stamped verbatim on success AND error envelopes, lean omission when empty, consume-once drain, non-object results wrapped as `{result, environment}`, per-tab `EnvReport` array form, targetless-upload validation (absolute-path requirement, stat-validated files, batch poisoning, paths-not-bytes on the wire), and the snapshot `NOTE:` leads for standing `fileChooser`/`attachBlocked` states), and the lease-free data-primitive contract (`net-contract.test.mjs` — `browser_fetch` schema bounds re-parsed from the registered `inputSchema` (timeout 1…300000, credentials enum, method/GET default, `max_inline_bytes` ≥0, absolute-URL requirement), the save-offload handler contract (auto-named `.txt`/`.bin`, `previewTruncated` vs the SW's own `truncated`, full body on disk, base64 preview cut on a 4-char quantum, non-fatal `fetchError`, lease-free wire shape), and `browser_cookies`'s url|domain requirement + wire filter forwarding) , plus the multi-browser daemon (`daemon-routing.test.mjs`, including the host browser wake: no wake without the env var, a default list never wakes, an engine call wakes and waits for `engine_confirmed`, concurrent calls POST once, the start limit and a host 503 each give one plain error, worded by where the start stopped; a daemon connection lost mid-wake is recovered and the call goes ahead once; a request cut off mid-flight is resent only when harmless (never `open_tab` or a non-GET fetch: `outcome_unknown`); only a bridge needing the newer protocol replaces an older daemon; the takeover drain (a call in flight finishes with its real result, new requests are refused `daemon_draining` and resent once by a v7 bridge, a killed old daemon does not stall the replacer), the nonce-tied handoff of leases and connected browsers (a call in the takeover's gap waits for a listed browser; cold, unlisted or bad handoffs refuse at once) and the pid + start-time lock; a refused forced engine claim gives the lease back and a claim refused while unconfirmed clears the parked lease; confirmation as state from `hello`, a waiter after confirmation answered at once, a replaced socket never confirming the new one, unknown extension messages journalled, `not_agent_page` naming the global id; `close_tab` refused `tab_leased` unless forced; a just-dropped browser waited for and a deliberate close failing at once; the daemon's lifetime (the last subscribed bridge leaving ends it, probes and unsubscribed connections do not, a drain keeps its own exit) and the detached launcher (no bridge parent, nonce and log handed through, a failed start exiting nonzero); the default browser setting; a wake joiner keeping its own deadline and message) and the engine-role guard (`engine-guard.test.mjs`, including the pop-up rule (`opened_from` only), the torn-copy startup refusal, the timer-free fetch and `tabOfTarget` signals, the coalesced held/busy report, confirm hooks surviving a failed or stalled tab mapping, revocation during a mapping in flight, the status diagnostics, `owner_viewing` and the `not_taken` text check), and the page-side shared focus (`helpers-shared-focus.test.mjs` — the user's field and selection restored around a synthetic type, `user_typing_here`, `user_text_unseen`, keys to the virtual focus, trusted begin/end, unviewed pages unchanged), and which results count as showing the user's text (`user-text-seen.test.mjs`). Everything except `daemon-routing.test.mjs` exercises pure helpers; that suite runs a real daemon in a temp runtime dir with both relay ports overridden to free ephemeral ports and fake extensions/bridges — it never binds or dials 9223/9224.

## License

MIT. Most of the codebase is from-scratch; the in-DOM accessibility walker (`browser-extension/inject/helpers.js`) is conceptually based on `hangwin/mcp-chrome`'s `accessibility-tree-helper.js` (MIT).
