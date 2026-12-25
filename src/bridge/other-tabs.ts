/**
 * What a tool result may say about a tab the call was not about.
 *
 * Page titles, addresses and error texts can hold a sign-in code or token in
 * any form, ordinary words included, and a tool result stays in the agent's
 * transcript for good. So nothing here judges whether a text looks secret:
 * results are built from known fields, and the only text taken from a tab is
 * the part of its host that is publicly registered or a fixed common word.
 *
 * Applied once, where daemon responses enter the bridge (client.ts), so an
 * older daemon or extension that still sends full details is covered too.
 */

import { BridgeRequest, BridgeTabMeta, DistributiveOmit, TabEnvState, TabInfo } from "../protocol";

/** Stands for whatever was cut, so an omission is never mistaken for the whole. */
const CUT = "…";

/** Shown whole; they carry nothing. */
const PLAIN_ADDRESSES = new Set(["about:blank", "chrome://newtab/"]);

/** Schemes that may be named. The rest of such an address is always cut. */
const NAMED_SCHEMES = new Set(["about:", "blob:", "chrome:", "chrome-extension:", "data:", "devtools:", "file:", "view-source:"]);

/** Country suffixes under which names are registered one level deeper. */
const DEEPER_SUFFIXES = new Set(
  ("co.uk org.uk ac.uk gov.uk com.au net.au org.au edu.au gov.au co.nz org.nz govt.nz co.jp co.kr co.in co.za co.id " +
    "com.br com.mx com.ar com.sg com.my com.hk com.tw com.cn com.tr").split(" "),
);

/** Endings nobody registers publicly: the name before one can be anything. */
const PRIVATE_ENDINGS = new Set("localhost local internal intranet private lan home corp arpa onion alt invalid".split(" "));

/** Subdomains that tell common sites apart (mail/docs of one provider). */
const COMMON_SUBDOMAINS = new Set(
  ("www m mail accounts account login auth app apps docs drive calendar chat meet maps news photos cloud portal " +
    "admin console dashboard support help blog shop store status api dev staging").split(" "),
);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The part of an address that identifies the site and cannot carry a secret:
 * the registered domain, plus common subdomain words. A hosting provider's
 * customer names, preview hosts and tokens in subdomains are cut.
 */
export function siteOnly(url: unknown): string {
  if (typeof url !== "string" || !url) return "";
  if (PLAIN_ADDRESSES.has(url)) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return CUT;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return NAMED_SCHEMES.has(u.protocol) ? u.protocol + CUT : CUT;
  const bare = !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash;
  const loopback = LOOPBACK.has(u.hostname);
  const port = !u.port ? "" : loopback ? `:${u.port}` : `:${CUT}`;
  return `${u.protocol}//${loopback ? u.hostname : publicHost(u.hostname)}${port}/${bare ? "" : CUT}`;
}

function publicHost(hostname: string): string {
  const labels = hostname.replace(/\.$/, "").split(".");
  const ending = labels[labels.length - 1]!;
  if (hostname.startsWith("[") || /^\d+$/.test(ending) || labels.length < 2) return CUT;
  if (PRIVATE_ENDINGS.has(ending)) return `${CUT}.${ending}`;
  let shown = DEEPER_SUFFIXES.has(labels.slice(-2).join(".")) ? 3 : 2;
  while (shown < labels.length && COMMON_SUBDOMAINS.has(labels[labels.length - shown - 1]!)) shown++;
  return (shown < labels.length ? `${CUT}.` : "") + labels.slice(-shown).join(".");
}

type Req = DistributiveOmit<BridgeRequest, "id">;

/** A daemon result with any other tab's details reduced. */
export function reduceResult(req: Req, result: unknown): unknown {
  if (req.type === "list_tabs" && Array.isArray(result)) return result.map(reduceListedTab);
  const reportsPrevious =
    req.type === "open_tab" ||
    req.type === "switch_tab" ||
    (req.type === "exec" && (req.command.kind === "bring_to_front" || req.command.kind === "show_tab"));
  if (!reportsPrevious || !result || typeof result !== "object") return result;
  const r = { ...result } as { previousActiveTab?: { id: number } | null; previousActiveTabError?: unknown };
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
    url: siteOnly(t.url),
    windowId: t.windowId,
    active: !!t.active,
    incognito: !!t.incognito,
    ...(t.browser ? { browser: t.browser } : {}),
    ...(t.leasedBy ? { leasedBy: t.leasedBy } : {}),
  };
}

/** A tab's environment with pop-ups reduced to their site. */
export function reduceEnv(env: TabEnvState | undefined): TabEnvState | undefined {
  if (!env?.events) return env;
  return {
    ...env,
    events: env.events.map((e) =>
      e.kind === "popup"
        ? { kind: "popup", tabId: e.tabId, url: siteOnly(e.url), restoredFocus: e.restoredFocus, leased: e.leased }
        : e,
    ),
  };
}

/**
 * The tab identity behind a result's `surface`: the site, and only when it can
 * be shown whole. No title even for the tab acted on, because acting on a tab
 * (putting the user's own back in front, say) is not asking to read it.
 */
export function reduceTabMeta(tab: BridgeTabMeta | undefined): BridgeTabMeta | undefined {
  const site = siteOnly(tab?.url);
  const host = /^https?:\/\/([^/]+)\//.exec(site)?.[1];
  return host && !host.includes(CUT) ? { url: site, title: "" } : undefined;
}
