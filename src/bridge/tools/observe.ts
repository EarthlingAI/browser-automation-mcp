import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  registerTool,
  ToolContext,
  execOnLeasedTab,
  updateSnapshotParams,
  targetTab,
} from "../registry";
import { coerceToArray, coerceBoolean, tabIdSchema } from "./coerce";
import { DEFAULT_MAX_CHARS, MAX_CHARS_LIMIT, MIN_CHARS_LIMIT } from "../session";
import { runUnifiedCapture } from "./capture";
import { saveToPathSchema, saveTreeToPathSchema } from "./save";

export function registerObserveTools(
  server: McpServer,
  ctx: ToolContext,
): void {
  registerTool(server, ctx, {
    name: "browser_snapshot",
    action: "snapshot",
    title: "Snapshot the page accessibility tree (optionally with screenshot)",
    description:
      "Accessibility-tree snapshot of the leased tab, returned as an indented outline in `payload.tree`: " +
      "one line per node, two spaces per depth level — `- {role} \"{name}\" [ref=N]`. The [ref=N] number is " +
      "the stable id you pass to interaction tools. Inline state follows the name: [checked] / [selected] / " +
      "[disabled] / [level=N], an input's current text as `= \"value\"` (a password as dots), and [occluded] (another layer covers " +
      "the element's centre — it's in the DOM but likely not what the user sees). A table serialises its rows " +
      "compactly: a collapsed row shows `values: \"a\", \"b\", …` with empty cells holding a \"\" slot so values " +
      "line up by column with the header row; a partially-shown table adds `(showing X of Y rows)` on its own " +
      "line. The snapshot spans the WHOLE page's semantic tree in DOCUMENT ORDER (landmarks, interactive " +
      "controls, text, tables — plus same-origin iframes and open shadow DOM), and nothing is ranked or silently " +
      "dropped: a longer page stops at `maxChars` with a NOTE giving the ref to continue `from`, and text cut " +
      "for length ends `…\" (+N chars)`, readable in full with `scope`. To locate something on a long page use " +
      "`find`. A `text` line's ref acts on the element holding it, and has no position for a trusted click. Refs are stable and non-evicting — a ref keeps resolving while its " +
      "element stays in the DOM even if a later snapshot omitted it; acting on a genuinely-removed ref returns an " +
      "error listing nearby refs. `screenshot` is tri-state: \"off\" (default, tree only), \"annotated\" (tree + a " +
      "native image block with each ref's number badged on the live page — vision-ready for planning the next " +
      "action), or \"raw\" (tree + clean pixels, no badges — for saving an artifact or showing the page as the " +
      "user sees it). Once \"annotated\" or \"raw\" is set, every subsequent action-tool auto-snapshot carries the " +
      "image forward in the same mode; costs ~150–250 ms per action, so pass \"off\" to drop back to tree-only.",
    // Not read-only: an explicit save_to_path / save_tree_to_path string writes, and
    // replaces, a file at a caller-chosen path. Only the default no-save call is pure.
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: {
      tabId: tabIdSchema.describe("Tab to snapshot. Defaults to the most recently leased tab."),
      detail: z
        .enum(["standard", "full"])
        .default("standard")
        .describe(
          "standard (default) = the semantic tree — interactive/nav/data/table nodes plus every " +
            "named node; full = the entire a11y tree including unnamed structural wrappers.",
        ),
      maxChars: z
        .coerce.number()
        .int()
        .min(MIN_CHARS_LIMIT)
        .max(MAX_CHARS_LIMIT)
        .default(DEFAULT_MAX_CHARS)
        .describe(
          "Longest outline to return, in characters. A longer page is shown from the top in document " +
            "order up to this length, with a NOTE saying where it continues; NOTE lines come on top. " +
            "Applies to the auto-snapshots that follow too, unless given with `scope`.",
        ),
      from: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Read on from this ref instead of the top — the ref a NOTE gave, or any ref of this tab. " +
            "Its ancestors are repeated for context. Per-call only.",
        ),
      find: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Return only the nodes whose text contains this (case-insensitive), each with its " +
            "ancestors and nearest neighbours — the cheapest way to locate something on a long page. " +
            "Searches the whole page, not just what fits. Per-call only.",
        ),
      viewportOnly: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe(
          "Restrict the snapshot to the visible viewport. Default false — the tree spans the whole " +
            "page. Applies to the auto-snapshots that follow too.",
        ),
      screenshot: z
        .enum(["off", "annotated", "raw"])
        .default("off")
        .describe(
          "Screenshot mode. \"off\" (default) — tree only, no image. " +
            "\"annotated\" — tree + image with each ref's numeric badge painted on its element " +
            "(vision-ready; what you want when planning the next action). " +
            "\"raw\" — tree + clean pixels with no badges (for saving a chart, capturing an artifact, " +
            "or showing the page as the user sees it). Once set to \"annotated\" or \"raw\", every " +
            "subsequent action-tool auto-snapshot returns the image in the same mode — set back to \"off\" to drop it.",
        ),
      // Image format is not an agent-facing arg — it follows `save_to_path`'s
      // extension when a string (".png" → PNG, ".jpg/.jpeg" → JPEG); defaults
      // to JPEG when no save is requested or when save_to_path:true (which
      // auto-names ".jpg"). See save.ts::resolveSavePath.
      quality: z
        .coerce.number()
        .int()
        .min(1)
        .max(100)
        .default(70)
        .describe(
          "JPEG quality (1–100). Ignored for PNG saves. Applies to inline (always JPEG) and to any `.jpg`/`.jpeg` save target.",
        ),
      maxWidth: z
        .coerce.number()
        .int()
        .min(64)
        .max(4096)
        .optional()
        .describe(
          "Downscale the screenshot to at most this width (preserves aspect ratio).",
        ),
      scope: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Snapshot only the subtree rooted at this ref (from a prior snapshot of the SAME tab) — " +
            "the drill-down lever when a page is too large or you only care about one region/table/row. " +
            "maxChars and viewportOnly apply within the scope, and text cut for length is shown in full. " +
            "Per-call only: never carried into auto-snapshots, and a scoped snapshot does not disturb the action-diff baseline. " +
            "For an fN: ref inside a cross-origin frame, pass includeCrossOriginFrames:true on the same call.",
        ),
      save_to_path: saveToPathSchema,
      save_tree_to_path: saveTreeToPathSchema,
      includeCrossOriginFrames: z
        .preprocess(coerceBoolean, z.boolean().default(false))
        .describe(
          "Descend cross-origin iframes (OOPIFs) and splice their content into the tree with " +
            "`fN:`-namespaced refs (e.g. `f1:5`) you can click/type like any other ref. Default false — " +
            "a normal snapshot shows a cross-origin frame as a single `[cross-origin frame — not descended]` " +
            "leaf. Set true for SCORM/embedded-app frames (e.g. a course player hosted on another domain). " +
            "Costs extra injection per frame; replayed on auto-snapshots until you set it false.",
        ),
    },
    handler: async ({
      tabId,
      detail,
      maxChars,
      from,
      find,
      viewportOnly,
      screenshot,
      quality,
      maxWidth,
      scope,
      save_to_path,
      save_tree_to_path,
      includeCrossOriginFrames,
    }) => {
      const target = targetTab(ctx, tabId);
      if (!target)
        throw new Error(
          "no leased tab; call browser_switch_tab or browser_open_tab first",
        );
      // Persist params for replaySnapshot's auto-snap pipeline. `scope`, `from`,
      // `find` and `save_tree_to_path` are NEVER persisted (invariant #39), nor is
      // `save_to_path` (invariant #8) — scoping is a per-call drill-down and
      // saving a per-call opt-in, never session modes.
      updateSnapshotParams(ctx.session, {
        detail,
        // A budget asked for one region is about that region.
        ...(scope ? {} : { maxChars }),
        viewportOnly,
        screenshot,
        quality,
        maxWidth,
        includeCrossOriginFrames,
      });
      return runUnifiedCapture(ctx, target, {
        detail,
        maxChars,
        viewportOnly,
        screenshot,
        quality,
        maxWidth,
        scope,
        from,
        find,
        save_to_path,
        save_tree_to_path,
        withTree: true,
        includeCrossOriginFrames,
      });
    },
  });

  registerTool(server, ctx, {
    name: "browser_console_messages",
    action: "other",
    title: "Recent console messages",
    description:
      "Recent console output from the leased tab (log, warn, error). Supports cursor pagination — pass `next_cursor` from a prior call to page back through history.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      tabId: tabIdSchema,
      limit: z.coerce.number().int().min(1).max(500).default(50),
      cursor: z
        .string()
        .optional()
        .describe("Opaque cursor from a prior call's next_cursor."),
    },
    handler: async ({ tabId, limit, cursor }) =>
      execOnLeasedTab(ctx, tabId, { kind: "console_messages", limit, cursor }),
  });

  registerTool(server, ctx, {
    name: "browser_network_requests",
    action: "other",
    title: "Recent network requests",
    description:
      "Recent network requests from the leased tab (method, URL, status, type, timing). For unfamiliar SPAs, call this first to discover real backend endpoints from xhr/fetch traffic before guessing endpoint paths. Default filter excludes images/scripts/stylesheets — pass `type` explicitly to include them. Supports cursor pagination.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    schema: {
      tabId: tabIdSchema,
      limit: z.coerce.number().int().min(1).max(500).default(50),
      cursor: z
        .string()
        .optional()
        .describe("Opaque cursor from a prior call's next_cursor."),
      urlPattern: z
        .string()
        .optional()
        .describe(
          "URL filter. Plain string = substring match. Wrap in /…/ to use a regex (e.g. `/\\/api\\/v2\\//`).",
        ),
      type: z
        .preprocess(
          coerceToArray,
          z
            .array(
              z.enum([
                "xmlhttprequest",
                "fetch",
                "image",
                "script",
                "document",
                "stylesheet",
                "other",
              ]),
            )
            .optional(),
        )
        .describe(
          "Resource types to include. Defaults to ['xmlhttprequest','fetch','document'] for API discovery (drops image/script noise).",
        ),
      methodIn: z
        .preprocess(
          coerceToArray,
          z
            .array(
              z.enum([
                "GET",
                "POST",
                "PUT",
                "DELETE",
                "PATCH",
                "OPTIONS",
                "HEAD",
              ]),
            )
            .optional(),
        )
        .describe("HTTP methods to include. Omit to include all."),
      statusGte: z
        .coerce.number()
        .int()
        .optional()
        .describe("Include only responses with status >= statusGte."),
      statusLt: z
        .coerce.number()
        .int()
        .optional()
        .describe("Include only responses with status < statusLt."),
    },
    handler: async ({
      tabId,
      limit,
      cursor,
      urlPattern,
      type,
      methodIn,
      statusGte,
      statusLt,
    }) =>
      execOnLeasedTab(ctx, tabId, {
        kind: "network_requests",
        limit,
        cursor,
        urlPattern,
        type,
        methodIn,
        statusGte,
        statusLt,
      }),
  });
}
