/**
 * Waking the host browser on demand (env BROWSER_AUTOMATION_MCP_HOST_WAKE_URL).
 *
 * A host application may start its browser only when something needs it. When
 * a call would land on that browser and it is not connected, the bridge POSTs
 * to the host's wake URL (no body, no auth header), which answers once the
 * browser runs, then waits on the daemon's `await_engine` — answered when the
 * browser's extension has connected AND reported `engine_confirmed` — and only
 * then lets the original call go ahead. Without the env var none of this runs.
 *
 * Where it lives: the wake is the bridge's, the wait is the daemon's. The
 * bridge holds the URL (it is configured per bridge, beside the host browser
 * id), so the daemon stays free of host HTTP calls; the daemon is the only
 * process that sees the extension's confirmation, so the wait is an event
 * there, not a poll here. Concurrent callers in one bridge process share one
 * in-flight wake per host browser id; separate bridge processes may each POST
 * once, which the host's wake route absorbs (it joins a launch in progress).
 */

import { BridgeRequest, DistributiveOmit } from "../protocol";

/**
 * How long one call may spend starting the host browser: the wake POST plus
 * the wait for its extension to connect and confirm. 30 s because a cold
 * headless launch on a slow machine takes up to ~10 s before the host answers,
 * the extension then reads its host config, fetches the claimable set and
 * dials the relay within about a second, and when the browser was already
 * running but its relay socket had dropped (e.g. the daemon was replaced) the
 * extension's reconnect backoff is capped at 15 s. 30 s covers the worst of
 * those with headroom while keeping a host that never comes up from stalling
 * the agent for long.
 */
export const HOST_BROWSER_START_LIMIT_MS = 30_000;

type Req = DistributiveOmit<BridgeRequest, "id">;

/**
 * Could this call land on the host browser? Cheap pre-filter before asking
 * the daemon which browsers are connected. Only calls that pick a browser by
 * choice qualify: a default browser_list_tabs (no browser) lists what is
 * connected and must never start anything — an idle host browser has no
 * pages to list. Tab-bound calls never wake: a tab id from before the host
 * browser stopped no longer exists. browser_fetch/browser_cookies never wake:
 * the host browser serves only the origins of tabs the agent holds there, and
 * an idle one holds none.
 */
export function mayTargetEngine(req: Req): boolean {
  // An incognito tab can only be Chrome's: the host browser has no incognito,
  // so starting it would only end in that refusal.
  if (req.type === "open_tab") return req.browser !== "chrome" && !req.incognito;
  if (req.type === "list_tabs") return req.browser === "engine" || req.browser === "auto";
  return false;
}

/** With the connection state known: does this call resolve to the host browser? */
export function targetsEngine(req: Req, chromeConnected: boolean): boolean {
  if (!mayTargetEngine(req)) return false;
  const choice = (req as { browser?: string }).browser ?? "auto";
  if (choice === "engine") return true;
  // auto: show:true means the host's viewer; otherwise chrome while connected.
  if (req.type === "open_tab" && req.show) return true;
  return !chromeConnected;
}

export interface WakeOptions {
  hostBrowserId: string;
  url: string;
  /**
   * The browser is already running (connected) but not yet confirmed: skip
   * the wake POST and only wait, within the same single limit.
   */
  alreadyRunning?: boolean;
  /** Daemon `await_engine` with the remaining time. */
  awaitReady: (timeoutMs: number) => Promise<unknown>;
  /** Tests only; production uses HOST_BROWSER_START_LIMIT_MS. */
  limitMs?: number;
}

/**
 * The one wake POST per host browser id in flight, shared by every caller
 * that needs it meanwhile. It has no deadline of its own: each caller races
 * it against its own; when the last caller has given up, it is aborted.
 */
interface SharedStart {
  done: Promise<void>;
  callers: number;
  abort: AbortController;
}
const inFlight = new Map<string, SharedStart>();

const CHECK_HOST = "ask the user to check the host application";

/**
 * Start the host browser (unless `alreadyRunning`) and wait until it can
 * serve. Callers share one wake POST per host browser id: a caller arriving
 * while it is in flight joins it rather than POSTing again. Each caller has
 * its own deadline, `limitMs` from when it called, covering its share of the
 * start and its own wait for the browser to become ready, and a failure
 * message that names its own wait (and says when it joined a start already
 * in progress).
 */
export async function wakeHostBrowser(opts: WakeOptions): Promise<void> {
  const limitMs = opts.limitMs ?? HOST_BROWSER_START_LIMIT_MS;
  const deadline = Date.now() + limitMs;
  const secs = Math.round(limitMs / 1000);
  const retry = `retry the call; if it keeps failing, ${CHECK_HOST}`;
  const joined = !opts.alreadyRunning && inFlight.has(opts.hostBrowserId);
  const of = joined ? " of this call, which joined a start already in progress" : "";
  // Each failure names the phase it stopped in: the host never answered the
  // start, or the browser runs but its extension never connected and confirmed.
  const notStarted = () =>
    new Error(`the host application's browser did not start within ${secs}s${of} — ${retry}`);
  const notReady = (running: string) =>
    new Error(
      `the host application's browser ${running} but did not connect and become ready within ${secs}s${of} — ${retry}`,
    );
  if (!opts.alreadyRunning) await joinStart(opts, limitMs, notStarted);
  const running = opts.alreadyRunning ? "is running" : "started";
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw notReady(running);
  try {
    await opts.awaitReady(remaining);
  } catch (e: any) {
    if (e?.kind === "engine_wait_timeout") throw notReady(running);
    throw e;
  }
}

/** Share (or begin) the wake POST, giving up on it at this caller's own deadline. */
async function joinStart(opts: WakeOptions, limitMs: number, notStarted: () => Error): Promise<void> {
  let start = inFlight.get(opts.hostBrowserId);
  if (!start) {
    const abort = new AbortController();
    const created: SharedStart = { done: Promise.resolve(), callers: 0, abort };
    created.done = postWake(opts.url, abort.signal).finally(() => {
      if (inFlight.get(opts.hostBrowserId) === created) inFlight.delete(opts.hostBrowserId);
    });
    // A start every caller gave up on still settles; nobody is left to read it.
    created.done.catch(() => {});
    inFlight.set(opts.hostBrowserId, created);
    start = created;
  }
  const shared = start;
  shared.callers++;
  const mine = AbortSignal.timeout(limitMs);
  let onTimeout: () => void = () => {};
  const timedOut = new Promise<never>((_, reject) => {
    onTimeout = () => reject(notStarted());
    mine.addEventListener("abort", onTimeout, { once: true });
  });
  try {
    await Promise.race([shared.done, timedOut]);
  } catch (e: any) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw notStarted();
    throw e;
  } finally {
    mine.removeEventListener("abort", onTimeout);
    timedOut.catch(() => {});
    // The last caller to give up ends the POST nobody is waiting for.
    if (--shared.callers === 0 && inFlight.get(opts.hostBrowserId) === shared) shared.abort.abort();
  }
}

/** The wake POST itself; resolves once the host says its browser runs. */
async function postWake(url: string, signal: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", signal });
  } catch (e: any) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
    throw new Error(
      `could not reach the host application to start its browser (${e?.cause?.code ?? e?.message ?? e}); ${CHECK_HOST}`,
    );
  }
  if (!res.ok) throw await refusal(res);
  // Drain the body so the connection is released; its content is not needed.
  await res.text().catch(() => "");
}

/** One plain error carrying the host's own message. */
async function refusal(res: Response): Promise<Error> {
  let body: { error?: unknown; code?: unknown } = {};
  try {
    body = JSON.parse(await res.text());
  } catch {
    /* not JSON */
  }
  const said = typeof body.error === "string" && body.error ? body.error : `HTTP ${res.status}`;
  if (res.status === 503) {
    if (body.code === "retry_later") {
      const after = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
      const when = Number.isFinite(after) && after > 0 ? `in ${after}s` : "shortly";
      return new Error(`the host application cannot start its browser right now: ${said} Retry ${when}.`);
    }
    return new Error(`the host application cannot start its browser: ${said} ${capitalize(CHECK_HOST)}.`);
  }
  return new Error(`the host application refused to start its browser (${res.status}): ${said}`);
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The wake URL from the environment, or undefined (with a logged reason) when
 * it is absent or unusable. Loopback http(s) only: the host application runs
 * on this machine, and the POST carries no auth header, so a route anywhere
 * else is a misconfiguration this bridge must not follow.
 */
export function parseWakeUrl(
  raw: string | undefined,
  log: (msg: string) => void = (m) => console.error(m),
): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let u: URL | undefined;
  try {
    u = new URL(value);
  } catch {
    /* reported below */
  }
  if (u && (u.protocol === "http:" || u.protocol === "https:") && isLoopbackHost(u.hostname)) return u.href;
  log(
    `[browser-automation-mcp] BROWSER_AUTOMATION_MCP_HOST_WAKE_URL="${value}" is not a loopback http(s) URL; the host browser will not be started on demand`,
  );
  return undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h === "[::1]") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}
