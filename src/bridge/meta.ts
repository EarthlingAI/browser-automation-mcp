/**
 * Server-level metadata surfaced to the host agent via MCP `instructions`.
 *
 * `BUILD_STAMP` is replaced at bundle time by esbuild's `define` option
 * (`scripts/build.js`). When the module is consumed without a build step
 * (rare — only direct ts-node-style execution), it falls back to "dev".
 * It is logged to stderr at bridge startup — deliberately NOT included in
 * SERVER_INSTRUCTIONS: hosts inject instructions into the model's system
 * prefix, and a per-build timestamp there would invalidate the host's
 * prompt cache on every rebuild.
 */

import type { BrowserKind } from "../protocol";

declare const __BUILD_STAMP__: string;
export const BUILD_STAMP: string =
  typeof __BUILD_STAMP__ === "undefined" ? "dev" : __BUILD_STAMP__;

export const SERVER_INSTRUCTIONS = `Cross-tab control of the user's own browser (Chrome, Edge or another Chromium-family browser) via a passive MV3 extension. Tabs act in the BACKGROUND by default — no window raise, no focus theft; agents coexist by leasing different tabs.

Lease: claim a tab (browser_switch_tab, or browser_open_tab auto-claims) before acting. When done, close a tab you opened (browser_close_tab) unless you are leaving it open for the user; release a tab you claimed (browser_release_tab) and never close it. A revoked/closed lease makes the next action return lease_required — re-claim and continue.

Observe-act loop: browser_snapshot returns the accessibility tree as indented '- {role} "{name}" [ref=N]' lines; pass a ref to the action tools (browser_click, browser_type, …), which auto-snapshot the change after acting. Each tool's own description carries its mechanics and output grammar — read it before first use.

Reach for the non-obvious surfaces:
• Drive a logged-in site's own API — browser_network_requests finds endpoints; browser_fetch (authenticated, CORS-free HTTP) and browser_cookies (cookies incl. httpOnly) call it. Lease-free.
• An element ignores an ordinary click, or the target is a <canvas>/cross-origin coordinate — escalate to real CDP input: trusted:true, browser_click_xy, browser_draw (costs a debugger infobar).
• A backgrounded canvas SPA (Sheets/Figma) renders stale in a screenshot — browser_activate_tab level:"render" (faithful, no window raise). level:"foreground" is the sole focus-steal, for OS pickers and native :focus gates.
• Canvas spreadsheet/doc data invisible to a snapshot — browser_clipboard moves it in and out.

Responses may carry an 'environment' field when the browser acted around your command — a dialog auto-answered, a popup opened (auto-leased to you), a file chooser intercepted (fulfil via browser_upload). Read it when present.`;

/**
 * Two-browser paragraph, appended only when the bridge has a host browser
 * identity (BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID) — a standalone install
 * never mentions a browser it cannot reach.
 */
export type DefaultBrowser = AgentBrowserChoice;

/**
 * The names agents and settings use for the two browsers. The user's own
 * browser is "user", whichever brand it is. Between bridge, daemon and
 * extension the same browser keeps the key "chrome" (protocol.ts BrowserKind):
 * every bridge installed on a machine shares one daemon, so that key changes
 * only with a protocol version, and no agent ever sees it. These two
 * functions are the only crossing: tools call wireBrowser on the way out, and
 * other-tabs.ts reduceResult calls agentTab on every result coming back.
 */
export type AgentBrowser = "user" | "engine";
export type AgentBrowserChoice = AgentBrowser | "auto";

export function wireBrowser<T extends AgentBrowserChoice>(b: T): Exclude<T, "user"> | "chrome" {
  return b === "user" ? "chrome" : (b as Exclude<T, "user">);
}

/** A tab, or any result carrying `browser`, as an agent is shown it. */
export function agentTab<T extends { browser?: BrowserKind }>(t: T): Omit<T, "browser"> & { browser?: AgentBrowser } {
  if (t.browser !== "chrome") return t as Omit<T, "browser"> & { browser?: AgentBrowser };
  return { ...t, browser: "user" };
}

/** How browser_open_tab picks a browser when the call names none. */
export function defaultBrowserPhrase(d: DefaultBrowser): string {
  if (d === "user") return "default here: user — the user's own browser; if it is not connected the call fails, nothing opens in the engine browser";
  if (d === "engine") return "default here: engine";
  return "default auto: the user's browser when connected; show:true prefers the engine browser";
}

export const HOST_BROWSER_INSTRUCTIONS = `Two browsers: "user" (the user's own browser) and "engine" (a browser run by the host application that embeds this server; its pages are shared with the user through the host's viewer). Tab results carry \`browser\`; browser_list_tabs lists both unless narrowed, so filter on \`browser\` before taking a windowId from it; browser_open_tab picks one with \`browser\` (${defaultBrowserPhrase("auto")}). browser_fetch and browser_cookies take the same \`browser\`; a named one is used with no fallback, and under auto a host whose engine tab you hold is read in the engine browser. In the engine browser, environment.userActed:true means the user used the page since your last snapshot — re-snapshot before reusing refs. An input action waits while the user holds a key, mouse button or touch there and proceeds on release (environment.waitedForUserMs says how long). On a page the user is viewing, your input never takes their typing focus: you act on your target and their focus and selection are put back. Refusals there: user_typing_here (the target is the field they are typing in; use another field or ask them) and user_text_unseen (replacing text they typed that no snapshot has shown you whole; scope a snapshot to the field first, append is always allowed), and user_typing_elsewhere (a field inside an embedded cross-origin frame while they type elsewhere on the page); not_taken means the page did not accept your text while their focus was kept, never a silent success. Trusted input (trusted:true, browser_click_xy, browser_draw) briefly holds the real focus, so a key the user presses in that moment can land in your target.`;

export function serverInstructions(hasHostBrowser: boolean, defaultBrowser: DefaultBrowser = "auto"): string {
  if (!hasHostBrowser) return SERVER_INSTRUCTIONS;
  const host =
    defaultBrowser === "auto"
      ? HOST_BROWSER_INSTRUCTIONS
      : HOST_BROWSER_INSTRUCTIONS.replace(
          `(${defaultBrowserPhrase("auto")})`,
          `(${defaultBrowserPhrase(defaultBrowser)})`,
        );
  return `${SERVER_INSTRUCTIONS}

${host}`;
}

export const DEFAULT_BROWSER_ENV = "BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER";

/**
 * The browser a call that names none goes to (env
 * BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER): "auto" (absent or empty; today's
 * rule), "user" or "engine". Anything else, or "engine" without a host
 * browser id, throws a plain startup error — never a silent fallback.
 */
export function parseDefaultBrowser(raw: string | undefined, hostBrowserId: string | undefined): DefaultBrowser {
  const v = raw?.trim().toLowerCase() ?? "";
  if (v === "" || v === "auto") return "auto";
  if (v === "user") return "user";
  if (v === "engine") {
    if (!hostBrowserId)
      throw new Error(
        `${DEFAULT_BROWSER_ENV}=engine needs BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID: without a host browser identity there is no engine browser to default to`,
      );
    return "engine";
  }
  throw new Error(`${DEFAULT_BROWSER_ENV}="${raw}" is not valid; use auto, user or engine`);
}
