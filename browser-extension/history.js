/**
 * Session-history target choice for browser_navigate_back.
 *
 * Pure and self-contained (no chrome.* access) so the decision can be tested
 * under node --test. The service worker reads the tab's history through CDP
 * `Page.getNavigationHistory` and traverses with `Page.navigateToHistoryEntry`
 * on the entry chosen here.
 *
 * Why not chrome.tabs.goBack: it follows the browser's Back button, which
 * skips entries the user never interacted with (the history-manipulation
 * intervention). Every entry an agent creates without a user gesture is such
 * an entry, so on a page only the agent touched Back jumped past the previous
 * page (often to the tab's initial blank page) or failed outright. Choosing
 * the index ourselves goes to exactly the previous entry.
 */

/** True for the placeholder a freshly opened tab starts on before any page. */
export function isBlankEntry(entry) {
  const url = entry?.url ?? "";
  return url === "" || url === "about:blank" || url.startsWith("about:blank#") || url.startsWith("about:blank?");
}

/**
 * Pick the history entry one step back.
 *
 * @param {{currentIndex:number, entries:{id:number,url:string,title?:string}[]}} history
 *   The CDP `Page.getNavigationHistory` result.
 * @returns {{entry:object, index:number} | {none:true, reason:"first_entry"|"only_blank_before"}}
 *
 * A blank entry counts as "no earlier page" only while it is part of the
 * leading run of blank entries — the placeholder every new tab starts on,
 * which nobody visited. Going back to it would silently show an empty page
 * instead of saying there is nothing to go back to. A blank entry with a real
 * page before it was navigated to deliberately and is a valid target.
 */
export function pickBackEntry(history) {
  const entries = Array.isArray(history?.entries) ? history.entries : [];
  const current = Number.isInteger(history?.currentIndex) ? history.currentIndex : -1;
  const index = Math.min(current, entries.length) - 1;
  if (index < 0) return { none: true, reason: "first_entry" };
  const leadingBlank = entries.slice(0, index + 1).every(isBlankEntry);
  if (leadingBlank) return { none: true, reason: "only_blank_before" };
  return { entry: entries[index], index };
}

/**
 * The agent-facing message when there is no earlier page to go back to.
 * @param {"first_entry"|"only_blank_before"|"unreadable"} reason
 */
export function noEarlierPageMessage(reason) {
  const why =
    reason === "only_blank_before"
      ? "the only entry before this page is the tab's initial blank page"
      : reason === "first_entry"
        ? "this page is the first entry in the tab's history"
        : "the browser reports none it will return to (the tab's history could not be read, so earlier pages the user never interacted with are out of reach)";
  return `No earlier page to go back to: ${why}. Nothing was changed. Use browser_navigate with the URL you want instead.`;
}

/** Error code carried on the no-earlier-page error. */
export const NO_EARLIER_PAGE = "no_earlier_page";
