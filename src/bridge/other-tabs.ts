/**
 * What a tool result may say about a tab the call did not ask to read.
 *
 * Page titles, addresses and browser error texts can hold a sign-in code or
 * token in any form and in any part, the host included, and a tool result stays
 * in the agent's transcript for good. So no text of the tab's is passed on, and
 * nothing here judges which text is safe: results are built from ids, flags and
 * this module's own fixed words.
 *
 * Applied once, where daemon responses enter the bridge (client.ts), so an
 * older daemon or extension that still sends full details is covered too.
 */

import { BridgeRequest, BrowserKind, DistributiveOmit, TabEnvState, TabInfo } from "../protocol";
import { agentTab } from "./meta";

/** What sort of page a tab shows, told by its address scheme alone. */
export type PageKind = "web" | "browser" | "extension" | "file" | "other";

const PAGE_KINDS = new Map<string, PageKind>([
  ["http", "web"],
  ["https", "web"],
  ["about", "browser"],
  ["chrome", "browser"],
  ["chrome-extension", "extension"],
  ["file", "file"],
]);

export function pageKind(url: unknown): PageKind {
  const scheme = typeof url === "string" ? url.slice(0, Math.max(0, url.indexOf(":"))).toLowerCase() : "";
  return PAGE_KINDS.get(scheme) ?? "other";
}

type Req = DistributiveOmit<BridgeRequest, "id">;

/**
 * A daemon result with any other tab's details reduced, and with the browser
 * it names given the name agents use (meta.ts agentTab). Doing that here
 * covers every result that carries `browser`, whichever request returned it.
 */
export function reduceResult(req: Req, result: unknown): unknown {
  if (req.type === "list_tabs" && Array.isArray(result)) return result.map((t) => agentTab(reduceListedTab(t)));
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const named = agentTab(result as { browser?: BrowserKind });
  const reportsPrevious =
    req.type === "open_tab" ||
    req.type === "switch_tab" ||
    (req.type === "exec" && (req.command.kind === "bring_to_front" || req.command.kind === "show_tab"));
  if (!reportsPrevious) return named;
  const r = { ...named } as { previousActiveTab?: { id: number } | null; previousActiveTabError?: unknown };
  // The id is all it takes to give the user their tab back.
  if (r.previousActiveTab) r.previousActiveTab = { id: Number(r.previousActiveTab.id) };
  // Raw text from the browser about a tab that is not this call's.
  if (r.previousActiveTabError) r.previousActiveTabError = "the tab in front could not be read";
  return r;
}

/**
 * Tabs this session holds are reduced too: a sign-in pop-up is held without
 * the agent ever having asked for it.
 */
function reduceListedTab(t: TabInfo) {
  return {
    id: t.id,
    page: pageKind(t.url),
    windowId: t.windowId,
    active: !!t.active,
    incognito: !!t.incognito,
    ...(t.browser ? { browser: t.browser } : {}),
    ...(t.leasedBy ? { leasedBy: t.leasedBy } : {}),
  };
}

/** A tab's environment with pop-ups named by id only. */
export function reduceEnv(env: TabEnvState | undefined): TabEnvState | undefined {
  if (!env?.events) return env;
  return {
    ...env,
    events: env.events.map((e) =>
      e.kind === "popup" ? { kind: "popup", tabId: e.tabId, restoredFocus: e.restoredFocus, leased: e.leased } : e,
    ),
  };
}
