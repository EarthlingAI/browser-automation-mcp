/**
 * What a tool result may say about a tab the call was not about.
 *
 * Tab addresses and titles carry sign-in codes and tokens, and a tool result
 * stays in the agent's transcript for good. A result therefore describes such
 * a tab only well enough to choose it: its site and a title with code-like
 * words cut. An agent that needs more asks for that tab by id.
 *
 * Applied once, where daemon responses enter the bridge (client.ts), so an
 * older daemon or extension that still sends full details is covered too.
 */

import { BridgeRequest, BridgeTabMeta, DistributiveOmit, TabEnvState } from "../protocol";

/** Stands for whatever was cut, so an omission is never mistaken for the whole. */
const CUT = "…";

/**
 * Scheme and host only. Everything after the host is dropped rather than
 * known-bad parameters: a token in a path cannot be told from a word.
 */
export function siteOnly(url: string | undefined): string {
  if (!url) return "";
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return CUT;
  }
  if (u.protocol === "about:" && /^[a-z]+$/.test(u.pathname) && !u.search && !u.hash) return url;
  if (!u.host) return `${u.protocol}${CUT}`;
  const site = `${u.protocol}//${u.host}/`;
  const whole = !u.username && !u.password && (u.pathname === "" || u.pathname === "/") && !u.search && !u.hash;
  return whole ? site : site + CUT;
}

/**
 * The title with every word that could be a code, token or address cut.
 * It cuts too much on purpose (years, all-capital names): the site beside it
 * still identifies the tab. A secret spelled as ordinary words is not
 * recognisable and stays.
 */
export function safeTitle(title: string | undefined): string {
  return (title ?? "")
    .split(/(\s+)/)
    .map((word) => (looksSecret(word) ? CUT : word))
    .join("")
    // Digits in short groups: "739 204", "1 2 3 4 5 6".
    .replace(/\p{Nd}(?:[^\p{L}\p{Nd}…]{1,3}\p{Nd}+|\p{Nd})*/gu, (run) =>
      run.replace(/\P{Nd}/gu, "").length >= 4 ? CUT : run,
    );
}

function looksSecret(word: string): boolean {
  const chars = word.replace(/[^\p{L}\p{Nd}]/gu, "");
  return (
    // An address (Chrome titles an untitled page with its address) or a parameter.
    /:\/\/|=.|\?[^\s?!.)]|[\w-]\.[\w-]+(?::\d+)?\/./.test(word) ||
    // 4+ letters and digits mixed or all digits: G-605172, 4f9a.
    (/\p{Nd}/u.test(chars) && chars.length >= 4) ||
    // All capitals: device codes such as WDJB-MJHT.
    /^\p{Lu}{4,}$/u.test(chars) ||
    // Letters-only tokens: case that keeps switching, or no word that long.
    (chars.match(/\p{Ll}\p{Lu}/gu)?.length ?? 0) >= 3 ||
    /[A-Za-z]{24,}/.test(word)
  );
}

type Req = DistributiveOmit<BridgeRequest, "id">;

/** A daemon result with any other tab's details reduced. */
export function reduceResult(req: Req, result: unknown): unknown {
  if (req.type === "list_tabs" && Array.isArray(result)) {
    // Tabs this session holds are reduced too: a sign-in pop-up is held
    // without the agent ever having asked for it.
    return result.map((t) => ({ ...t, url: siteOnly(t?.url), title: safeTitle(t?.title) }));
  }
  const reportsPrevious =
    req.type === "open_tab" ||
    req.type === "switch_tab" ||
    (req.type === "exec" && (req.command.kind === "bring_to_front" || req.command.kind === "show_tab"));
  const previous = reportsPrevious && (result as { previousActiveTab?: { id: number } | null } | null)?.previousActiveTab;
  // The id is all it takes to give the user their tab back.
  return previous ? { ...(result as object), previousActiveTab: { id: previous.id } } : result;
}

/** A tab's environment with pop-up addresses reduced to their site. */
export function reduceEnv(env: TabEnvState | undefined): TabEnvState | undefined {
  if (!env?.events) return env;
  return {
    ...env,
    events: env.events.map((e) => (e.kind === "popup" ? { ...e, url: siteOnly(e.url) } : e)),
  };
}

/**
 * The tab identity stamped on a result's `surface`. `refused`: the caller does
 * not hold the tab, so it gets no title at all.
 */
export function reduceTabMeta(tab: BridgeTabMeta, refused: boolean): BridgeTabMeta {
  return { url: siteOnly(tab.url), title: refused ? "" : safeTitle(tab.title) };
}
