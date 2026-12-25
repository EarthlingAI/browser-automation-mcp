import { createConnection, Socket } from "node:net";
import { randomBytes } from "node:crypto";
import {
  BridgeRequest,
  BridgeResponse,
  BridgeTabMeta,
  CHROME_ONLY_DAEMON_PROTOCOL,
  DAEMON_DRAINING_KIND,
  DAEMON_DRAINING_MESSAGE,
  DAEMON_PROTOCOL_VERSION,
  DATA_BROWSER_PROTOCOL_VERSION,
  DistributiveOmit,
  ExtCommand,
  TabId,
  TabEnvState,
} from "../protocol";
import { reduceEnv, reduceResult, reduceTabMeta } from "./other-tabs";
import { mayTargetEngine, targetsEngine, wakeHostBrowser } from "./wake";

/** First daemon protocol with browser_state + await_engine (host browser wake). */
const WAKE_PROTOCOL_VERSION = 2;

type Resolver = (m: BridgeResponse) => void;

type Endpoint = { port: number; token: string };

/**
 * Ask the connected daemon to shut down for a takeover tagged `takeoverNonce`;
 * resolves once accepted, with `closed` settling when that connection closes
 * (spawn.ts::replaceDaemon waits for it before spawning).
 */
export type RequestShutdown = (takeoverNonce: string) => Promise<{ closed: Promise<void> }>;

/** How many takeover drains one request waits out before failing plainly. */
const MAX_DRAIN_WAITS = 3;

export interface DaemonClientOptions {
  /** Host browser identity (env BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID) — unlocks this bridge's engine browser. */
  hostBrowserId?: string;
  /**
   * Host's wake URL (env BROWSER_AUTOMATION_MCP_HOST_WAKE_URL): POSTed to start
   * the host browser when a call needs it and it is not connected. Absent =
   * never woken (calls fail "engine browser not connected" as before).
   */
  hostWakeUrl?: string;
  /** Tests only: the wake's time limit (production: wake.ts HOST_BROWSER_START_LIMIT_MS). */
  wakeLimitMs?: number;
  /**
   * Replace an older versioned daemon: given its endpoint and a function that
   * asks it to shut down, return the new daemon's endpoint (spawn.ts::replaceDaemon).
   */
  replaceDaemonFn?: (old: Endpoint, requestShutdown: RequestShutdown) => Promise<Endpoint>;
  /**
   * Take over a pre-version daemon (no shutdown request) and return the new
   * daemon's endpoint (spawn.ts::takeOverPreVersionDaemon). Used only when
   * this bridge has a host browser identity; throws to leave it alone.
   */
  takeOverPreVersionFn?: (old: Endpoint) => Promise<Endpoint>;
}

/**
 * Environment state as surfaced on a tool envelope: per-tab, tabId stamped so
 * a session holding several leases can attribute each event/standing state.
 * A single object when one tab reported, an array when several did.
 */
export type EnvReport =
  | (TabEnvState & { tabId: TabId })
  | Array<TabEnvState & { tabId: TabId }>;

export class DaemonClient {
  private socket: Socket | null = null;
  private buffer = "";
  private pending = new Map<string, Resolver>();
  readonly sessionId: string;
  private connected = false;
  private _endpoint: { port: number; token: string };
  // Serialises concurrent recovery attempts inside one bridge — multiple send() calls
  // that race past `!this.connected` all await the same respawn rather than each spawning.
  private recoveryPromise: Promise<void> | null = null;
  /**
   * Environment state accumulated off daemon responses (ok AND error) since
   * the last `takeEnv()`, keyed PER TAB — a session can hold several leases,
   * and an exec on tab B must not disturb (or masquerade as) tab A's state.
   * A tool call spans SEVERAL daemon round-trips (act + auto-snapshot +
   * resolve_ref probes …), so events from every hop merge here and ride out
   * once on the tool's final envelope, tabId-stamped. Standing states
   * (fileChooser / attachBlocked) overwrite per tab — the extension re-stamps
   * them on every response, so the latest copy is always current.
   */
  private pendingEnv = new Map<TabId, TabEnvState>();
  /**
   * Acted tab identity accumulated off `exec` responses since the last
   * `takeTab()`, for the automation-run surface member (target host + title).
   * A tool call spans several exec hops (act + auto-snapshot + resolve_ref
   * probes) all on the same leased tab, so the latest stamp is the acted tab —
   * last-write-wins names the single target the surface needs (unlike the
   * per-tab event accumulation in `pendingEnv`).
   *
   * ASSUMPTION: at most one tool call is in flight per bridge at a time — the
   * same one-call-in-flight invariant `pendingEnv`/`takeEnv()` already rely on.
   * Genuinely concurrent tool calls (parallel tool_use) could interleave their
   * exec hops here and cross-contaminate a surface's host/title; a redesign
   * would key this per in-flight call, but the whole envelope-stamping layer
   * shares that assumption, so this field does not break it further.
   */
  private pendingTab: BridgeTabMeta | undefined;
  /**
   * The connected daemon's protocol version; `null` for a pre-version daemon
   * (answers subscribe without one). Such a daemon serves the user's Chrome
   * exactly as before but knows nothing of engine browsers.
   */
  daemonProtocolVersion: number | null = null;
  private replacing = false;
  /** Settles when the current daemon socket closes. */
  private socketClosed: Promise<void> = Promise.resolve();
  /**
   * Set when the current daemon is draining (protocol 7 takeover): a request
   * came back `daemon_draining` or the daemon wrote `daemon_closing`. It is
   * the current socket's close: nothing more is sent on that socket; every
   * request waits for the close, then reconnects (to the daemon replacing
   * it) and goes out there.
   */
  private drainWait: Promise<void> | null = null;

  constructor(
    endpoint: Endpoint,
    readonly agentLabel: string | undefined,
    private readonly ensureDaemonFn: () => Promise<Endpoint>,
    private readonly opts: DaemonClientOptions = {},
  ) {
    this._endpoint = endpoint;
    this.sessionId = randomBytes(8).toString("hex");
  }

  async connect(): Promise<void> {
    this.socket = createConnection(this._endpoint.port, "127.0.0.1");
    this.socket.setNoDelay(true);
    const sock = this.socket;
    const closed = new Promise<void>((resolve) => sock.once("close", () => resolve()));
    this.socketClosed = closed;
    this.drainWait = null;
    this.socket.on("data", (chunk) => this.handleData(chunk, closed));
    // Per-socket: each respawn replaces `this.socket` and gets its own close handler.
    // Old socket's close fires before recover()'s new `connect` resolves, so a stale
    // close cannot drain entries that were registered after recovery completed.
    // Draining pending here is the fail-fast contract — in-flight callers reject with
    // "daemon connection lost" instead of hanging forever on a dead resolver.
    this.socket.on("close", () => {
      this.connected = false;
      if (this.pending.size > 0) {
        const drained = Array.from(this.pending.values());
        this.pending.clear();
        const err = { ok: false, error: "daemon connection lost" } as const;
        for (const resolve of drained) {
          resolve(err as unknown as BridgeResponse);
        }
        console.error(
          `[browser-automation-mcp] daemon socket closed; drained ${drained.length} in-flight request(s)`,
        );
      }
    });
    await new Promise<void>((resolve, reject) => {
      this.socket!.once("connect", () => resolve());
      this.socket!.once("error", reject);
    });
    this.connected = true;
    const sub = (await this.sendOnce({
      type: "subscribe",
      sessionId: this.sessionId,
      agentLabel: this.agentLabel,
      token: this._endpoint.token,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      ...(this.opts.hostBrowserId ? { hostBrowserId: this.opts.hostBrowserId } : {}),
    })) as { protocolVersion?: unknown } | undefined;
    const v = sub?.protocolVersion;
    this.daemonProtocolVersion = typeof v === "number" ? v : null;
    if (this.daemonProtocolVersion === null) {
      // Pre-version daemon: no shutdown request. Only a bridge with a host
      // browser needs anything it lacks, so only such a bridge takes it over
      // (OS-verified, see spawn.ts). If that is not possible it keeps serving
      // the user's Chrome; engine-browser calls are refused clearly.
      if (this.opts.hostBrowserId && this.opts.takeOverPreVersionFn && !this.replacing) {
        await this.takeOverPreVersionDaemon();
      } else {
        console.error(
          "[browser-automation-mcp] connected to a pre-version daemon; the engine browser is unavailable until that daemon is restarted",
        );
      }
    } else if (
      this.daemonProtocolVersion < this.neededDaemonProtocol() &&
      this.opts.replaceDaemonFn &&
      !this.replacing
    ) {
      await this.replaceOlderDaemon();
    }
  }

  /**
   * The lowest daemon protocol this bridge needs. Every bump so far changed
   * only host-browser behaviour, so only a bridge with a host browser id needs
   * the newest; a chrome-only bridge keeps an older daemon that serves it
   * rather than restarting the daemon (and every session's leases) shared by
   * the agents on this machine.
   */
  private neededDaemonProtocol(): number {
    return this.opts.hostBrowserId ? DAEMON_PROTOCOL_VERSION : CHROME_ONLY_DAEMON_PROTOCOL;
  }

  /** Stop a pre-version daemon and reconnect to one from this build; on failure stay put. */
  private async takeOverPreVersionDaemon(): Promise<void> {
    this.replacing = true;
    try {
      const fresh = await this.opts.takeOverPreVersionFn!(this._endpoint);
      this.close();
      this._endpoint = fresh;
      await this.connect();
    } catch (err: any) {
      console.error(
        `[browser-automation-mcp] pre-version daemon kept (${err?.message ?? err}); the engine browser is unavailable until it restarts`,
      );
    } finally {
      this.replacing = false;
    }
  }

  /** Ask the older daemon to exit and reconnect to one from this build. */
  private async replaceOlderDaemon(): Promise<void> {
    this.replacing = true;
    try {
      const fresh = await this.opts.replaceDaemonFn!(this._endpoint, async (takeoverNonce) => {
        const closed = this.socketClosed;
        await this.sendOnce({
          type: "shutdown",
          reason: `bridge protocol ${DAEMON_PROTOCOL_VERSION} replaces daemon protocol ${this.daemonProtocolVersion}`,
          takeoverNonce,
        });
        return { closed };
      });
      this.close();
      this._endpoint = fresh;
      await this.connect();
    } catch (err: any) {
      // The older daemon still serves every request after accepting a
      // shutdown it did not complete (it refuses only a second shutdown), and
      // replaceDaemon restored its endpoint, so stay on it.
      console.error(
        `[browser-automation-mcp] older daemon kept (${err?.message ?? err}); the engine browser is unavailable until it restarts`,
      );
    } finally {
      this.replacing = false;
    }
  }

  private handleData(chunk: Buffer, closed: Promise<void>): void {
    this.buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg.id && msg.type === "daemon_closing") {
        this.onDaemonClosing(closed);
        continue;
      }
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
      }
    }
  }

  /**
   * The draining daemon's last line: it answered everything it read before
   * writing it and reads nothing after, so every request still unanswered on
   * this socket never ran. They are failed as `daemon_draining` and `send`
   * sends them again once the socket has closed.
   */
  private onDaemonClosing(closed: Promise<void>): void {
    if (closed !== this.socketClosed) return;
    this.drainWait = closed;
    const unanswered = Array.from(this.pending.values());
    this.pending.clear();
    for (const resolve of unanswered)
      resolve({ id: "", ok: false, error: DAEMON_DRAINING_MESSAGE, kind: DAEMON_DRAINING_KIND });
  }

  /**
   * Send one request. A daemon being replaced (protocol 7 drain) refuses it
   * `daemon_draining` before running it: wait for that daemon's socket to
   * close, reconnect, and send it again — safe for every request, since the
   * refused one never ran.
   */
  async send(req: DistributiveOmit<BridgeRequest, "id">): Promise<unknown> {
    for (let waits = 0; ; waits++) {
      try {
        return await this.sendRecovering(req);
      } catch (err: any) {
        if (err?.kind !== DAEMON_DRAINING_KIND || waits >= MAX_DRAIN_WAITS) throw err;
        await (this.drainWait ?? this.socketClosed);
      }
    }
  }

  private async sendRecovering(req: DistributiveOmit<BridgeRequest, "id">): Promise<unknown> {
    if (this.drainWait) await this.drainWait;
    if (!this.connected) await this.recover();
    // Set once the request itself is handed to the socket: a connection lost
    // before that (e.g. during the host-browser wake) loses nothing.
    let sent = false;
    const attempt = async (): Promise<unknown> => {
      this.refuseEngineOnPreVersionDaemon(req);
      await this.wakeHostBrowserIfNeeded(req);
      sent = true;
      return await this.sendOnce(req);
    };
    try {
      return await attempt();
    } catch (err) {
      if (this.isConnectionError(err) && !this.connected) {
        await this.recover();
        // In flight when the connection dropped: it may already have run.
        // Send it again only when running it twice does no harm.
        if (sent && !this.neverWritten(err) && !safeToResend(req)) throw outcomeUnknown(req);
        sent = false;
        return await attempt();
      }
      // No resend on "extension not connected": the daemon itself waits for
      // a browser that just dropped to reconnect (its next connection is the
      // signal), bounded by the call's deadline (daemon/server.ts sendExt).
      throw err;
    }
  }

  /** An older daemon ignores `browser` where it is newer, and would silently act elsewhere. */
  private refuseEngineOnPreVersionDaemon(req: DistributiveOmit<BridgeRequest, "id">): void {
    if (
      this.daemonProtocolVersion === null &&
      (req.type === "open_tab" || req.type === "list_tabs") &&
      req.browser === "engine"
    ) {
      const e: any = new Error(
        "the engine browser is unavailable: the running browser daemon predates it. It is replaced the next time it restarts (for example when the host application or this machine restarts); until then use browser:\"chrome\"",
      );
      e.kind = "daemon_outdated";
      throw e;
    }
    // A daemon before protocol 6 ignores `browser` on fetch/cookies and would
    // follow the auto rule. Without a host browser every read is Chrome's
    // anyway, so only a pin it could break is refused.
    if (
      (req.type === "fetch" || req.type === "cookies") &&
      (req.browser === "engine" || (req.browser === "chrome" && this.opts.hostBrowserId)) &&
      (this.daemonProtocolVersion ?? 0) < DATA_BROWSER_PROTOCOL_VERSION
    ) {
      const e: any = new Error(
        "the running browser daemon is too old to keep this request in one browser, so nothing was sent. It is replaced the next time it restarts (for example when the host application or this machine restarts); until then omit `browser` to let it choose",
      );
      e.kind = "daemon_outdated";
      throw e;
    }
  }

  /** sendOnce refused before writing anything: the request never left this process. */
  private neverWritten(err: unknown): boolean {
    return err instanceof Error && err.message === "daemon not connected";
  }

  /**
   * Before a call that would land on the host browser (wake.ts): go straight
   * on when the daemon says it is ready (connected AND confirmed); when it
   * is connected but unconfirmed, only wait (`await_engine`, no wake POST);
   * when it is not connected, wake it and wait. One limit, no retry loop.
   * A daemon without `engineReady` (protocol 2) keeps the older rule: go on
   * whenever it is connected. No-op without a wake URL, for calls that
   * cannot target it, and on a daemon too old to report browser state.
   */
  private async wakeHostBrowserIfNeeded(req: DistributiveOmit<BridgeRequest, "id">): Promise<void> {
    const { hostWakeUrl, hostBrowserId } = this.opts;
    if (!hostWakeUrl || !hostBrowserId || !mayTargetEngine(req)) return;
    if ((this.daemonProtocolVersion ?? 0) < WAKE_PROTOCOL_VERSION) return;
    const state = (await this.sendOnce({ type: "browser_state" })) as
      | { chrome?: boolean; engine?: boolean; engineReady?: boolean }
      | undefined;
    if (!state || !targetsEngine(req, !!state.chrome)) return;
    const ready = typeof state.engineReady === "boolean" ? state.engineReady : !!state.engine;
    if (ready) return;
    await wakeHostBrowser({
      hostBrowserId,
      url: hostWakeUrl,
      alreadyRunning: !!state.engine,
      limitMs: this.opts.wakeLimitMs,
      awaitReady: (timeoutMs) => this.sendOnce({ type: "await_engine", timeoutMs }),
    });
  }

  /**
   * Fold one exec response's env into ITS TAB's accumulator. Events concat
   * (each is a drained one-shot — never re-sent). Standing states are
   * replaced WHOLESALE by the newest response for that tab: the extension
   * re-stamps them on every response while the condition holds, so their
   * absence on a fresh exec env (or an env-less exec response) means the
   * condition cleared — for that tab only.
   */
  private noteEnv(tabId: TabId, env: TabEnvState | undefined): void {
    const prior = this.pendingEnv.get(tabId);
    const events = [...(prior?.events ?? []), ...(env?.events ?? [])];
    // userActed is sticky across the hops of one tool call: the action hop
    // reports it and the auto-snapshot hop that follows must not erase it.
    const userActed = Boolean(prior?.userActed || env?.userActed);
    // Waits for the user to let go add up across the hops of one tool call.
    const waits = [prior?.waitedForUserMs, env?.waitedForUserMs].filter(
      (n): n is number => typeof n === "number",
    );
    const waitedForUserMs = waits.length ? waits.reduce((a, b) => a + b, 0) : undefined;
    if (
      !events.length &&
      !env?.fileChooser &&
      !env?.attachBlocked &&
      !userActed &&
      waitedForUserMs === undefined
    ) {
      this.pendingEnv.delete(tabId);
      return;
    }
    this.pendingEnv.set(tabId, {
      ...(userActed ? { userActed: true } : {}),
      ...(waitedForUserMs !== undefined ? { waitedForUserMs } : {}),
      ...(events.length ? { events } : {}),
      ...(env?.fileChooser ? { fileChooser: env.fileChooser } : {}),
      ...(env?.attachBlocked ? { attachBlocked: env.attachBlocked } : {}),
    });
  }

  /**
   * Consume-once: everything accumulated since the last take, tabId-stamped,
   * for the tool envelope. Single object when one tab reported (the common
   * case), array when several did.
   */
  takeEnv(): EnvReport | undefined {
    if (this.pendingEnv.size === 0) return undefined;
    const all = [...this.pendingEnv.entries()].map(([tabId, env]) => ({
      tabId,
      ...env,
    }));
    this.pendingEnv.clear();
    return all.length === 1 ? all[0] : all;
  }

  /** Non-consuming look at one tab's accumulated env (e.g. snapshot NOTE lead). */
  peekEnv(tabId: TabId): TabEnvState | undefined {
    return this.pendingEnv.get(tabId);
  }

  /**
   * Consume-once acted-tab identity for the surface member. Cleared on every
   * take so a following tool call that does no exec (e.g. browser_list_tabs)
   * doesn't inherit the prior call's tab.
   */
  takeTab(): BridgeTabMeta | undefined {
    const tab = this.pendingTab;
    this.pendingTab = undefined;
    return tab;
  }

  private sendOnce(
    req: DistributiveOmit<BridgeRequest, "id">,
  ): Promise<unknown> {
    const id = randomBytes(8).toString("hex");
    const full = { id, ...req } as BridgeRequest;
    const closed = this.socketClosed;
    return new Promise((resolve, reject) => {
      if (this.drainWait) {
        // The daemon is draining: nothing more goes out on this socket.
        const e: any = new Error(DAEMON_DRAINING_MESSAGE);
        e.kind = DAEMON_DRAINING_KIND;
        reject(e);
        return;
      }
      this.pending.set(id, (msg) => {
        // Env riding on the daemon response (exec only). Both paths — an
        // errored action still surfaces what happened in the environment.
        if (req.type === "exec") this.noteEnv(req.tabId, reduceEnv(msg.env));
        // Acted-tab identity for the surface member (exec only; ok AND error).
        // Later hops on the same tool call overwrite — the last exec is the
        // acted tab (its auto-snapshot / probes run on the same tab).
        if (req.type === "exec" && msg.tab) {
          const refused = !msg.ok && (msg.error === "lease_required" || msg.kind === "not_agent_page");
          this.pendingTab = reduceTabMeta(msg.tab, refused);
        }
        if (msg.ok) resolve(reduceResult(req, msg.result));
        else {
          const err: any = new Error(msg.error);
          err.leasedBy = msg.leasedBy;
          err.since = msg.since;
          err.hint = msg.hint;
          err.recovery = msg.recovery;
          err.kind = msg.kind;
          // Every later request on this socket would be refused too.
          if (msg.kind === DAEMON_DRAINING_KIND && closed === this.socketClosed) this.drainWait = closed;
          reject(err);
        }
      });
      if (!this.connected || !this.socket) {
        this.pending.delete(id);
        reject(new Error("daemon not connected"));
        return;
      }
      try {
        this.socket.write(JSON.stringify(full) + "\n");
      } catch (writeErr) {
        this.pending.delete(id);
        reject(writeErr);
      }
    });
  }

  private isConnectionError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    if (err.message === "daemon connection lost") return true;
    if (err.message === "daemon not connected") return true;
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPIPE" || code === "ECONNRESET" || code === "ECONNREFUSED";
  }

  private async recover(): Promise<void> {
    if (this.recoveryPromise) return this.recoveryPromise;
    this.recoveryPromise = (async () => {
      try {
        const fresh = await this.ensureDaemonFn();
        this._endpoint = fresh;
        await this.connect();
      } finally {
        this.recoveryPromise = null;
      }
    })();
    return this.recoveryPromise;
  }

  exec(tabId: TabId, command: ExtCommand): Promise<unknown> {
    return this.send({ type: "exec", tabId, command });
  }

  close(): void {
    try {
      this.socket?.end();
    } catch {
      /* ignore */
    }
  }
}

type Req = DistributiveOmit<BridgeRequest, "id">;

/**
 * May a request that was in flight when the daemon connection dropped be sent
 * again? It may already have run. Opening a tab twice opens two, and a
 * non-GET/HEAD fetch may repeat a side effect, so those are not resent. Every
 * other request is harmless to repeat: reads, claims and releases converge on
 * the same state; closing a closed tab at worst reports that it is gone; and
 * an `exec` cannot act twice, because leases die with the connection (the
 * daemon that answers the retry is a fresh one holding none, or the same one,
 * which released this session's leases when the socket closed), so the
 * resend fails `lease_required` instead of acting again. A takeover drain
 * (protocol 7) hands leases on to the new daemon, but only after answering
 * every request it read, so nothing it ran is ever cut off — and anything
 * it did not answer never ran (`daemon_closing`, `send`).
 */
function safeToResend(req: Req): boolean {
  if (req.type === "open_tab") return false;
  if (req.type === "fetch") {
    const method = (req.req.method ?? "GET").toUpperCase();
    return method === "GET" || method === "HEAD";
  }
  return true;
}

function outcomeUnknown(req: Req): Error {
  const msg =
    req.type === "open_tab"
      ? "The connection to the browser daemon dropped while the tab was being opened, so it may have opened; it was not opened again. Call browser_list_tabs to check before opening it again."
      : "The connection to the browser daemon dropped while the request was in flight, so it may have been sent; it was not sent again. Check whether it took effect before repeating it.";
  const e: any = new Error(msg);
  e.kind = "outcome_unknown";
  return e;
}
