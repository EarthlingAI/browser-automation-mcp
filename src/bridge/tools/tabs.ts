import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  registerTool,
  registerActionTool,
  execOnLeasedTab,
  targetTab,
  ToolContext,
} from "../registry";
import { TabInfo } from "../../protocol";
import { TAB_ID_STRIDE } from "../../daemon/browsers";
import { coerceBoolean } from "./coerce";
import { HOST_BROWSER_START_LIMIT_MS } from "../wake";
import { DEFAULT_BROWSER_ENV, DefaultBrowser } from "../meta";

const ENGINE_DESC =
  '"engine" = a browser run by the host application that embeds this server; its pages are shared with the user, who may be using them';

/** `browser` for browser_open_tab; omitted = this server's default browser. */
function openBrowserSchema(defaultBrowser: DefaultBrowser) {
  const auto = `"auto" = chrome when the user's extension is connected, else the engine browser`;
  const omitted =
    defaultBrowser === "chrome"
      ? `Omit for the default here, "chrome" (if the user's Chrome is not connected the call fails; nothing is opened in the engine browser).`
      : defaultBrowser === "engine"
        ? `Omit for the default here, "engine".`
        : `Omit for the default, "auto".`;
  return z
    .enum(["auto", "chrome", "engine"])
    .optional()
    .describe(`"chrome" = the user's own Chrome; ${ENGINE_DESC}. ${auto}. ${omitted}`);
}

const listBrowserSchema = z
  .enum(["chrome", "engine"])
  .optional()
  .describe(
    `Narrow to one browser. Omit to list every browser you can reach. "chrome" = the user's own Chrome; ${ENGINE_DESC}.`,
  );

/** Engine-browser tab ids are offset by the daemon; chrome ids are not. */
function isEngineTab(tabId: number | undefined): boolean {
  return tabId !== undefined && tabId >= TAB_ID_STRIDE;
}

export function registerTabTools(
  server: McpServer,
  ctx: ToolContext,
  opts: { defaultBrowser?: DefaultBrowser } = {},
): void {
  // Env BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER: where a call that names no
  // browser goes. A call's own `browser` always wins.
  const defaultBrowser = opts.defaultBrowser ?? "auto";
  registerTool(server, ctx, {
    name: "browser_list_tabs",
    action: "tab",
    title: "List browser tabs",
    description:
      "List open tabs in every browser you can reach (or one, with `browser`). Returns id, page, windowId, active, incognito, browser, and leasedBy. So that no tab's sign-in codes or tokens reach you, titles and addresses are left out: page is only the kind (web, browser, extension, file or other). Find a tab with `query`, e.g. a site name: it matches the full address and title, and the ids returned are the tabs that match. To read one, claim it and snapshot it. A windowId belongs to its tab's browser: to choose a Chrome window for browser_open_tab, take it from a tab whose browser is \"chrome\" (or list with browser:\"chrome\"). In the engine browser only the pages you may use are listed. Lease-free; changes no page. " +
      `With browser:"engine", when the engine browser is not running the host application may start it first and the call waits until it is ready — up to ${HOST_BROWSER_START_LIMIT_MS / 1000} s; without \`browser\` nothing is started and only connected browsers are listed.`,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      query: z
        .string()
        .optional()
        .describe("Site name, address part or title words to find a tab by: a case-insensitive substring of its full title or URL, neither of which the result shows."),
      browser: listBrowserSchema,
    },
    handler: async ({ query, browser }) => {
      const tabs = (await ctx.daemon.send({
        type: "list_tabs",
        query,
        ...(browser ? { browser } : {}),
      })) as TabInfo[];
      // Annotate each tab with byCurrentSession for direct lease-ownership checks
      // without parsing the agentLabel string.
      const mySessionId = ctx.daemon.sessionId;
      return tabs.map((t) => {
        if (!t.leasedBy) return t;
        return {
          ...t,
          leasedBy: {
            ...t.leasedBy,
            byCurrentSession: t.leasedBy.sessionId === mySessionId,
          },
        };
      });
    },
  });

  registerTool(server, ctx, {
    name: "browser_open_tab",
    action: "tab",
    title: "Open a new tab",
    description:
      "Open a URL in a new tab and auto-claim the lease. Defaults to background (no focus change). Close the tab with browser_close_tab when you are done with it, unless you are leaving it open for the user. Returns the actual loaded url/title, `browser`, a `navigated` flag and a `settledAt` timestamp. " +
      "The engine browser has no incognito and no windows to choose; when it is not running the host application may start it first, which can take several seconds; its tab cap may refuse a new page. Refusals there: engine_unconfirmed (the host application has not yet confirmed which pages you may use — retry in a moment) and not_agent_page (that page is not yours to use).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: {
      url: z.string().url().describe("URL to open."),
      background: z
        .preprocess(coerceBoolean, z.boolean().default(true))
        .describe(
          "Open without raising the browser window or activating the tab.",
        ),
      windowId: z
        .coerce.number()
        .int()
        .optional()
        .describe(
          "Open into this Chrome window (the windowId of a tab browser_list_tabs lists with browser \"chrome\"; the engine browser has no windows to choose). Omit for the current/focused window — the default that suits almost every call.",
        ),
      incognito: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe(
          "Open in a fresh incognito window. Best-effort: this extension may be blocked from driving incognito tabs unless the user enabled \"Allow in Incognito\" — you'll get an honest error if so.",
        ),
      browser: openBrowserSchema(defaultBrowser),
      show: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe(
          "Show the page to the user. Engine browser: shown to the user in the host application's viewer without taking focus. Chrome: opens it as the active tab (same as background:false). With browser at auto, show:true opens it in the engine browser when you have one and it is connected or the host application starts it on demand, else in Chrome.",
        ),
    },
    handler: async ({ url, background, windowId, incognito, browser, show }) => {
      const chosen = browser ?? defaultBrowser;
      let tab: TabInfo & { navigated?: boolean; settledAt?: number };
      try {
        tab = (await ctx.daemon.send({
          type: "open_tab",
          url,
          background,
          windowId,
          incognito,
          browser: chosen,
          ...(show ? { show: true } : {}),
        })) as TabInfo & { navigated?: boolean; settledAt?: number };
      } catch (err: any) {
        // Defaulted to the user's Chrome by this server's setting: say so
        // plainly. The engine browser is never woken or used instead.
        if (!browser && defaultBrowser === "chrome" && err?.kind === "extension_disconnected") {
          const e: any = new Error(
            `The user's Chrome is not connected, and this server is set to open tabs there when a call names no browser (${DEFAULT_BROWSER_ENV}=chrome), so nothing was opened. Ask the user to open Chrome, or pass browser:"engine" to use the engine browser.`,
          );
          e.kind = err.kind;
          e.recovery = err.recovery;
          throw e;
        }
        throw err;
      }
      ctx.session.lastLeasedTab = tab.id;
      return tab;
    },
  });

  registerTool(server, ctx, {
    name: "browser_close_tab",
    action: "tab",
    title: "Close a tab",
    description:
      "Close a tab by id. Releases the lease. A tab another session holds is refused tab_leased (with leasedBy), as browser_switch_tab is; pass force:true with a reason to close it anyway.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      tabId: z.coerce.number().int().describe("Tab id from browser_list_tabs."),
      force: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe("Close a tab another session holds. Required reason."),
      reason: z
        .string()
        .optional()
        .describe("Why you are closing another session's tab. Required when force:true."),
    },
    handler: async ({ tabId, force, reason }) => {
      if (force && !reason) throw new Error("force:true requires reason");
      const r = await ctx.daemon.send({
        type: "close_tab",
        tabId,
        ...(force ? { force, reason } : {}),
      });
      if (ctx.session.lastLeasedTab === tabId)
        ctx.session.lastLeasedTab = undefined;
      return r;
    },
  });

  registerTool(server, ctx, {
    name: "browser_switch_tab",
    action: "tab",
    title: "Claim a tab lease",
    description:
      "Claim the lease on an existing tab so this session can act on it. Errors with leasedBy if held; pass force:true with a reason to revoke. Returns previousActiveTab, the id of the tab the user had in front (null if none), so you can restore focus later if desired. Call browser_release_tab when you finish controlling the tab so other sessions can claim it.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      tabId: z.coerce.number().int().describe("Tab id from browser_list_tabs."),
      force: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe("Revoke another session's lease. Required reason."),
      reason: z
        .string()
        .optional()
        .describe("Why you are revoking. Required when force:true."),
    },
    handler: async ({ tabId, force, reason }) => {
      if (force && !reason) throw new Error("force:true requires reason");
      const r = await ctx.daemon.send({
        type: "switch_tab",
        tabId,
        force,
        reason,
      });
      ctx.session.lastLeasedTab = tabId;
      return r;
    },
  });

  registerTool(server, ctx, {
    name: "browser_release_tab",
    action: "tab",
    title: "Release tab lease(s)",
    description:
      "Release the lease on a tab so another session can claim. The tab stays open. Omit tabId to release all this session's leases.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      tabId: z
        .coerce.number()
        .int()
        .optional()
        .describe("Tab id to release. Omit to release all."),
    },
    handler: async ({ tabId }) => {
      const r = await ctx.daemon.send({ type: "release_tab", tabId });
      if (tabId !== undefined && ctx.session.lastLeasedTab === tabId)
        ctx.session.lastLeasedTab = undefined;
      else if (tabId === undefined) ctx.session.lastLeasedTab = undefined;
      return r;
    },
  });

  // ─── Activation & focus ───────────────────────────────────────────
  // browser_activate_tab exposes an ordered visibility spectrum over the leased
  // tab. "background"/"render" route to CDP focus-emulation (no window raise, no
  // focus theft); "foreground" is the SOLE sanctioned focus-steal (raises the
  // window). This is a tool-layer surface only — the ExtCommand kinds
  // (set_focus_emulation / bring_to_front) and the invariant #1/#2/#29
  // enforcement point in background.js are unchanged.

  registerTool(server, ctx, {
    name: "browser_activate_tab",
    action: "tab",
    title: "Set tab visibility level (render / focus)",
    description:
      "Set the visibility level of the leased tab along an ordered spectrum. " +
      '"background" — drop focus-emulation; the tab returns to Chrome\'s natural background throttling (~0fps requestAnimationFrame). ' +
      '"render" (default) — enable CDP focus-emulation so a backgrounded canvas SPA (Google Sheets, Figma, Miro) renders as if visible+focused, WITHOUT raising the window or stealing focus. Screenshots and on-screen selection/scroll/menu rendering become faithful; also use it to watch a background auth/OAuth or redirect flow paint faithfully as it runs. This is a rendering/visibility aid, NOT an input precondition — synthetic events and ordinary actions reach the page regardless. ' +
      '"foreground" — the SOLE focus-steal: genuinely raises the browser window and activates the tab, stealing the user\'s focus. Reserve for focus-dependent flows emulation can\'t satisfy: OS file pickers, clipboard-paste permission prompts, drag-and-drop, native :focus-gated UI. Returns previousActiveTab (its id) so you can restore the user\'s prior tab afterward. ' +
      '"show" — let the user see the page: in the engine browser it is shown to the user in the host application\'s viewer without taking focus; in Chrome it is the same as "foreground". ' +
      'Most canvas/rendering needs are met by "render" — only escalate to "foreground" when a native focus gate truly requires it.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      level: z
        .enum(["background", "render", "foreground", "show"])
        .default("render")
        .describe(
          'Ordered visibility level. "background" = drop focus-emulation (natural throttling); ' +
            '"render" (default) = focus-emulation on (faithful rendering, no window raise, no focus theft); ' +
            '"foreground" = raise the window and steal focus (the only level that does); ' +
            '"show" = engine browser: shown to the user in the host application\'s viewer without taking focus; Chrome: same as "foreground".',
        ),
      tabId: z
        .coerce.number()
        .int()
        .optional()
        .describe("Tab id. Omit to use the current leased tab."),
    },
    handler: async ({ level, tabId }) => {
      const target = targetTab(ctx, tabId);
      const cmd =
        level === "show" && isEngineTab(target)
          ? ({ kind: "show_tab" } as const)
          : level === "foreground" || level === "show"
            ? ({ kind: "bring_to_front" } as const)
            : ({ kind: "set_focus_emulation", enabled: level === "render" } as const);
      return execOnLeasedTab(ctx, tabId, cmd);
    },
  });

  registerActionTool(server, ctx, {
    name: "browser_resize",
    action: "tab",
    title: "Resize the tab viewport",
    description:
      "Resize the leased tab's viewport to width×height CSS pixels via CDP device-metrics emulation — WITHOUT raising the window or stealing focus (same debugger-scoped infra as browser_activate_tab render mode). window.innerWidth/Height, media queries, and responsive layout reflect the new size, so you can exercise mobile/tablet/desktop breakpoints. The override is sticky per tab (re-asserted across an action sequence) and clears on tab close or extension reload. Auto-snapshots the reflowed layout.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      width: z
        .coerce.number()
        .int()
        .min(1)
        .max(16384)
        .describe("Viewport width in CSS pixels."),
      height: z
        .coerce.number()
        .int()
        .min(1)
        .max(16384)
        .describe("Viewport height in CSS pixels."),
      tabId: z
        .coerce.number()
        .int()
        .optional()
        .describe("Tab id. Omit to use the current leased tab."),
    },
    handler: async ({ width, height, tabId }) =>
      execOnLeasedTab(ctx, tabId, { kind: "resize", width, height }),
  });

  registerTool(server, ctx, {
    name: "browser_handle_dialog",
    action: "click",
    title: "Pre-arm a response to the next native JS dialog",
    description:
      "Pre-arm an auto-response for the leased tab's next native JS dialog (alert / confirm / prompt / beforeunload). " +
      "Call BEFORE the action that triggers the dialog — typically right before a browser_click on a button you know fires a confirm. " +
      'Set disposition to "accept" or "dismiss"; pass promptText to fill a prompt() dialog\'s input. ' +
      'lifetime "one_shot" (default) clears the disposition after the next dialog fires; "sticky" persists across multiple dialogs until you call again with clear:true. ' +
      "With no handler armed, the safe-default answers every dialog: alert/confirm/prompt are dismissed, beforeunload is accepted (the agent's own navigation proceeds) — each auto-answer is reported in the response's `environment.events`. Arm only to accept a confirm/prompt, or to dismiss a beforeunload (i.e. STAY on the page). " +
      "Pass clear:true (xor with disposition) to disarm an existing handler. " +
      "Uses CDP Page.javascriptDialogOpening + Page.handleJavaScriptDialog under the hood — no window raise, no focus theft.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      disposition: z
        .enum(["accept", "dismiss"])
        .optional()
        .describe(
          'How to answer the next dialog. "accept" clicks OK; "dismiss" clicks Cancel. Omit when clearing.',
        ),
      promptText: z
        .string()
        .optional()
        .describe(
          'Text to enter into a prompt() dialog before accepting. Ignored for alert/confirm/beforeunload. Only meaningful with disposition:"accept".',
        ),
      lifetime: z
        .enum(["one_shot", "sticky"])
        .default("one_shot")
        .describe(
          '"one_shot" (default) — auto-clear after the next dialog fires. "sticky" — persist until you call again with clear:true (useful for "spam-confirm everything in this flow").',
        ),
      clear: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe(
          "Disarm any existing handler on this tab. Mutually exclusive with disposition.",
        ),
      tabId: z
        .coerce.number()
        .int()
        .optional()
        .describe("Tab id. Omit to use the current leased tab."),
    },
    handler: async ({ disposition, promptText, lifetime, clear, tabId }) => {
      // xor validation BEFORE any daemon hop: caller must arm xor clear.
      if (clear && disposition !== undefined) {
        throw new Error(
          "handle_dialog: pass either `disposition` (to arm) or `clear:true` (to disarm), not both.",
        );
      }
      if (!clear && disposition === undefined) {
        throw new Error(
          'handle_dialog: pass `disposition:"accept"|"dismiss"` to arm, or `clear:true` to disarm.',
        );
      }
      // Mirror CP6's `f.kind ?? "type"` / CP7's `mechanism ?? "auto"` pattern so
      // zod-bypassing tests (which skip the schema default) still see the
      // documented default on the wire.
      const effectiveLifetime = lifetime ?? "one_shot";
      const cmd = clear
        ? ({ kind: "handle_dialog", clear: true } as const)
        : ({
            kind: "handle_dialog",
            disposition,
            ...(promptText !== undefined ? { promptText } : {}),
            lifetime: effectiveLifetime,
          } as const);
      return execOnLeasedTab(ctx, tabId, cmd);
    },
  });
}
