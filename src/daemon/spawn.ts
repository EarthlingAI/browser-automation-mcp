/**
 * Daemon-spawn helpers shared by the bridge entry point and the in-bridge
 * recovery path. Race protection (daemon.lock held by a live process +
 * endpoint-file polling + probePort) is identical for cold start and mid-session recovery — a single
 * implementation serves both.
 *
 * Daemon re-exec auto-selects by whether the entry script exists on disk:
 * direct `process.execPath` re-exec when it does (dev / standalone), else
 * re-enter via the host dispatcher (`MCP_HOST_DISPATCHER`) since the compiled
 * host runs the source from memory. See `daemonCommand` for the branch.
 *
 * The daemon is never a descendant of the bridge that starts it: the bridge
 * runs a short-lived launcher (same entry, `--daemon-launch`) that starts the
 * daemon detached and exits at once (`spawnDaemon`, `launchDaemon`). Hosts
 * stop an MCP by killing its process tree, and the daemon is shared by every
 * bridge on the machine, so stopping one bridge must never take it down.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  openSync,
  unlinkSync,
  appendFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
  DAEMON_LOCK_FILE,
  DAEMON_PORT_FILE,
  DAEMON_TOKEN_FILE,
  TAKEOVER_NONCE_ENV,
} from "../protocol";
import {
  commandLineOf,
  findListeningPid,
  looksLikeDaemonCommandLine,
  pidAlive,
  processStartTime,
} from "./takeover";

/**
 * The running daemon's bridge endpoint from the runtime dir, or null. Lives
 * here (not in server.ts) so spawn logic carries no WebSocket dependency.
 */
export function readDaemonEndpoint(
  runtimeDir: string,
): { port: number; token: string } | null {
  const pf = join(runtimeDir, DAEMON_PORT_FILE);
  const tf = join(runtimeDir, DAEMON_TOKEN_FILE);
  if (!existsSync(pf) || !existsSync(tf)) return null;
  const port = parseInt(readFileSync(pf, "utf8").trim(), 10);
  const token = readFileSync(tf, "utf8").trim();
  if (!port || !token) return null;
  return { port, token };
}

export function probePort(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    setTimeout(() => done(false), timeoutMs);
  });
}

export async function waitForDaemon(
  runtimeDir: string,
  timeoutMs = 30_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (readDaemonEndpoint(runtimeDir)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`daemon did not write endpoint within ${timeoutMs}ms`);
}

// ─── daemon.lock ─────────────────────────────────────────────────────
//
// Content: "<ms timestamp> <holder pid> <holder start time>". The start time
// is the OS's creation time for that pid (takeover.ts::processStartTime), or
// "-" when it is not known. A bridge of this build treats the lock as held
// exactly while that process lives: the pid must be running AND the OS must
// report the same creation time for it now, so a pid reused by a later
// process never reads as the holder. Holding is a signal, not an age — a
// replacement may hold it through a long drain. When the start time is
// unknown (or the OS lookup fails) it falls back to the age rule below.
//
// Older bridges parseInt the content as a timestamp with a 30 s TTL — the
// first token stays a timestamp for them. They never reach that rule during
// a drain: the draining daemon keeps its endpoint files and its listener, so
// they connect to it. As it exits it refreshes the timestamp
// (refreshDaemonLockTimestamp) and the replacer rewrites it as it spawns, so
// an older bridge that loses its socket then waits rather than spawning.

/** Age rule for locks without a known holder (and older bridges' only rule). */
const LOCK_AGE_MS = 30_000;

export interface LockLookups {
  pidAlive: (pid: number) => boolean;
  processStartTime: (pid: number) => Promise<string | null>;
}
const osLockLookups: LockLookups = { pidAlive, processStartTime };

export function parseDaemonLock(text: string): { ts: number; pid?: number; start?: string } {
  const [ts, pid, start] = text.trim().split(/\s+/);
  const n = Number(pid);
  return {
    ts: parseInt(ts ?? "", 10),
    ...(Number.isInteger(n) && n > 0 ? { pid: n } : {}),
    ...(start && start !== "-" ? { start } : {}),
  };
}

/** Is daemon.lock held by a live process (or, failing a known holder, young)? */
export async function daemonLockHeld(
  runtimeDir: string,
  lookups: LockLookups = osLockLookups,
): Promise<boolean> {
  let text: string;
  try {
    text = readFileSync(join(runtimeDir, DAEMON_LOCK_FILE), "utf8");
  } catch {
    return false;
  }
  const lock = parseDaemonLock(text);
  const young = Number.isFinite(lock.ts) && Date.now() - lock.ts < LOCK_AGE_MS;
  if (lock.pid === undefined) return young;
  if (!lookups.pidAlive(lock.pid)) return false;
  if (lock.start === undefined) return young;
  const now = await lookups.processStartTime(lock.pid);
  if (now === null) return young;
  return now === lock.start;
}

let ownStart: Promise<string | null> | undefined;
let ownStartKnown: string | null | undefined;
/** This process's OS creation time, looked up once. */
function ownStartTime(lookups: LockLookups = osLockLookups): Promise<string | null> {
  ownStart ??= lookups.processStartTime(process.pid).then((s) => (ownStartKnown = s));
  return ownStart;
}

function writeDaemonLock(runtimeDir: string): void {
  writeFileSync(
    join(runtimeDir, DAEMON_LOCK_FILE),
    `${Date.now()} ${process.pid} ${ownStartKnown ?? "-"}`,
  );
}

function daemonLockIsOurs(runtimeDir: string): boolean {
  try {
    return parseDaemonLock(readFileSync(join(runtimeDir, DAEMON_LOCK_FILE), "utf8")).pid === process.pid;
  } catch {
    return false;
  }
}

function releaseDaemonLock(runtimeDir: string): void {
  if (daemonLockIsOurs(runtimeDir)) unlinkQuiet(join(runtimeDir, DAEMON_LOCK_FILE));
}

/**
 * Restart the lock's age (first token) and keep its holder — called by a
 * draining daemon on its way out, so an older bridge that loses its socket
 * then finds a young lock and waits for the replacer's daemon.
 */
export function refreshDaemonLockTimestamp(runtimeDir: string): void {
  const path = join(runtimeDir, DAEMON_LOCK_FILE);
  try {
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.trim().replace(/^\S*/, String(Date.now())));
  } catch {
    /* no lock: nothing to refresh */
  }
}

export async function ensureDaemon(
  runtimeDir: string,
  scriptPath: string,
): Promise<{ port: number; token: string }> {
  mkdirSync(runtimeDir, { recursive: true });
  const existing = readDaemonEndpoint(runtimeDir);
  // Daemon cleans up its endpoint files on SIGINT/SIGTERM, but a hard kill (reboot,
  // Task Manager, OOM) leaves them behind. Probe before trusting them so we self-heal.
  let held: boolean | undefined;
  if (existing) {
    if (await probePort(existing.port)) return existing;
    console.error(
      `[browser-automation-mcp] stale endpoint on :${existing.port}; respawning daemon`,
    );
    // The lock goes too only when nobody holds it: a bridge replacing a
    // daemon that just died keeps it, and this one waits below.
    unlinkEndpointFiles(runtimeDir);
    held = await daemonLockHeld(runtimeDir);
    if (!held) unlinkQuiet(join(runtimeDir, DAEMON_LOCK_FILE));
  }

  if (held ?? (await daemonLockHeld(runtimeDir))) {
    await waitForDaemon(runtimeDir);
    return (
      readDaemonEndpoint(runtimeDir) ??
      (() => {
        throw new Error("daemon failed to start");
      })()
    );
  }
  return spawnDaemonHoldingLock(runtimeDir, scriptPath);
}

/**
 * Spawn a daemon from THIS bridge's build and wait for its endpoint. The
 * caller must already have decided to spawn (ensureDaemon's lock check, or
 * replaceDaemon, which holds the lock across the old daemon's exit).
 */
async function spawnDaemonHoldingLock(
  runtimeDir: string,
  scriptPath: string,
  takeoverNonce?: string,
): Promise<{ port: number; token: string }> {
  writeDaemonLock(runtimeDir);
  try {
    return await spawnDaemon(runtimeDir, scriptPath, takeoverNonce);
  } finally {
    // Held while this process lives, so it must be given back: the daemon is
    // up (its endpoint now answers everyone) or it failed to start.
    releaseDaemonLock(runtimeDir);
  }
}

/** The launcher's flag: start the daemon detached, then exit (`launchDaemon`). */
export const DAEMON_LAUNCH_FLAG = "--daemon-launch";

/**
 * The command that runs this server's entry with `flag` (`--daemon` or
 * `DAEMON_LAUNCH_FLAG`), in the same shape for the launcher and the daemon.
 */
export function daemonCommand(
  scriptPath: string,
  flag: string,
  env: NodeJS.ProcessEnv = process.env,
): { cmd: string; args: string[] } {
  if (existsSync(scriptPath)) {
    // Dev / standalone: real entry file on disk — re-exec it directly.
    return { cmd: process.execPath, args: [scriptPath, flag] };
  }
  // Compiled host mode: source is compiled into the host binary and run in
  // memory, so scriptPath is synthetic. Re-enter through the host dispatcher
  // contract — the host injects MCP_HOST_DISPATCHER on every spawned MCP
  // child so sidecar processes can re-invoke themselves by name.
  const dispatcherRaw = env.MCP_HOST_DISPATCHER;
  if (!dispatcherRaw) {
    throw new Error(
      "daemon entry not on disk and MCP_HOST_DISPATCHER unset — cannot spawn daemon",
    );
  }
  // The host publishes either a plain executable path or (leading '[') a JSON
  // argv prefix — source-mode hosts have no single spawnable exe, only an
  // interpreter bootstrap.
  const dispatcher: string[] = dispatcherRaw.trimStart().startsWith("[")
    ? JSON.parse(dispatcherRaw)
    : [dispatcherRaw];
  return {
    cmd: dispatcher[0] ?? "",
    args: [...dispatcher.slice(1), "run-mcp", "browser-automation-mcp", flag],
  };
}

async function spawnDaemon(
  runtimeDir: string,
  scriptPath: string,
  takeoverNonce: string | undefined,
): Promise<{ port: number; token: string }> {
  // Redirect daemon output to .runtime/daemon.log so crashes (e.g. EADDRINUSE) are diagnosable.
  const logFd = openSync(join(runtimeDir, "daemon.log"), "a");
  const { cmd, args } = daemonCommand(scriptPath, DAEMON_LAUNCH_FLAG);
  // Only the daemon started for a takeover gets its nonce (and so loads the
  // lease handoff); a cold start never inherits one. The launcher hands this
  // env and the log fd on to the daemon unchanged.
  const env: NodeJS.ProcessEnv = { ...process.env, BROWSER_AUTOMATION_MCP_RUNTIME_DIR: runtimeDir };
  delete env[TAKEOVER_NONCE_ENV];
  if (takeoverNonce) env[TAKEOVER_NONCE_ENV] = takeoverNonce;
  // The launcher is our child only for the moment it takes to start the
  // daemon; Node reaps it when it exits (no zombie). Its failure is reported
  // here and in daemon.log; the endpoint wait below is what decides.
  const launcher = spawn(cmd, args, {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
    env,
  });
  launcher.once("error", (err) => {
    console.error(`[browser-automation-mcp] daemon launcher failed to start: ${err.message}`);
  });
  launcher.once("exit", (code, signal) => {
    if (code !== 0)
      console.error(
        `[browser-automation-mcp] daemon launcher exited ${code ?? signal}; the daemon may not have started (see daemon.log)`,
      );
  });
  launcher.unref();

  await waitForDaemon(runtimeDir);
  return (
    readDaemonEndpoint(runtimeDir) ??
    (() => {
      throw new Error("daemon failed to start");
    })()
  );
}

/**
 * The launcher (`--daemon-launch`): start the daemon detached and exit as soon
 * as it is running, so its recorded parent is a process that no longer exists
 * (POSIX reparents it to init, which reaps it; on Windows no parent-pid walk
 * from the bridge reaches it). The daemon gets this process's env (runtime
 * dir, takeover nonce or none) and its stdout/stderr (daemon.log) exactly as
 * the bridge set them. Detached and hidden: no console window on Windows, its
 * own session on POSIX. A failure to start it exits 1 with a line in
 * daemon.log, and the bridge reports the nonzero exit.
 */
export function launchDaemon(scriptPath: string): void {
  const fail = (err: unknown): never => {
    console.error(`[daemon-launch] could not start the daemon: ${(err as Error)?.message ?? err}`);
    process.exit(1);
  };
  let daemon: ReturnType<typeof spawn>;
  try {
    const { cmd, args } = daemonCommand(scriptPath, "--daemon");
    daemon = spawn(cmd, args, {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
  } catch (err) {
    return fail(err);
  }
  daemon.once("error", fail);
  daemon.once("spawn", () => {
    daemon.unref();
    process.exit(0);
  });
}

type Endpoint = { port: number; token: string };

/** Pre-version takeover only: how long a terminated daemon gets to release its port. */
const OLD_DAEMON_EXIT_MS = 10_000;

/** Wait for a port to stop accepting connections; true when it closed in time. */
async function waitPortClosed(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await probePort(port, 200))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !(await probePort(port, 200));
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* already gone */
  }
}

/** Remove the endpoint files (the lock is released separately, only by its holder). */
function unlinkEndpointFiles(runtimeDir: string): void {
  unlinkQuiet(join(runtimeDir, DAEMON_PORT_FILE));
  unlinkQuiet(join(runtimeDir, DAEMON_TOKEN_FILE));
}

function restoreEndpointFiles(runtimeDir: string, ep: Endpoint): void {
  writeFileSync(join(runtimeDir, DAEMON_PORT_FILE), String(ep.port));
  writeFileSync(join(runtimeDir, DAEMON_TOKEN_FILE), ep.token, { mode: 0o600 });
}

/** Record a takeover in the liveness journal the new daemon writes to. */
function journalTakeover(runtimeDir: string, fields: Record<string, unknown>): void {
  try {
    appendFileSync(
      join(runtimeDir, "liveness.jsonl"),
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "daemon_takeover",
        bridgePid: process.pid,
        ...fields,
      }) + "\n",
    );
  } catch {
    /* forensics must never break the takeover */
  }
}

/**
 * Ask the older daemon to shut down, tagging the takeover with `takeoverNonce`;
 * resolves once it accepted, with `closed` settling when the socket that
 * carried the request closes — the old daemon's exit (or death).
 */
export type RequestShutdown = (takeoverNonce: string) => Promise<{ closed: Promise<void> }>;

/**
 * Replace an OLDER versioned daemon with one from this bridge's build.
 *
 * Takes `daemon.lock` FIRST (unless another live bridge already holds it:
 * then that one is replacing it, and this one waits like any other), so
 * every bridge that loses its socket when the old daemon exits (old or new
 * build) waits for the endpoint instead of racing to spawn its own (an old
 * bridge winning that race would resurrect the old daemon).
 *
 * The shutdown carries a fresh takeover nonce. A protocol 7+ daemon then
 * drains: calls in flight finish with their real results, new ones are
 * refused (`daemon_draining`), and when none is left it writes its leases to
 * the handoff file tagged with the nonce and exits. The signal to go on is
 * our own socket to it closing — no polling and no time limit (each call in
 * flight has its own deadline in the daemon). If it dies mid-drain the close
 * still comes, no handoff is written, and the takeover goes on. An older
 * daemon exits at once and ignores the nonce. Only then are the endpoint
 * files removed and the new daemon spawned with the nonce, so it alone loads
 * the handoff — never into a port still bound: if the old daemon closed our
 * socket but still listens, it is left running with its endpoint restored.
 *
 * If the shutdown is refused (e.g. another bridge is already replacing it),
 * fall back to the ordinary ensureDaemon wait.
 */
export async function replaceDaemon(
  runtimeDir: string,
  scriptPath: string,
  old: Endpoint,
  requestShutdown: RequestShutdown,
): Promise<Endpoint> {
  mkdirSync(runtimeDir, { recursive: true });
  if (!daemonLockIsOurs(runtimeDir) && (await daemonLockHeld(runtimeDir))) {
    console.error(
      "[browser-automation-mcp] another bridge holds daemon.lock (replacing the daemon); waiting for it",
    );
    return ensureDaemon(runtimeDir, scriptPath);
  }
  // A drain may outlast the age rule: record who holds the lock.
  await ownStartTime();
  writeDaemonLock(runtimeDir);
  const takeoverNonce = randomBytes(16).toString("hex");
  let closed: Promise<void>;
  try {
    ({ closed } = await requestShutdown(takeoverNonce));
  } catch (err: any) {
    releaseDaemonLock(runtimeDir);
    console.error(
      `[browser-automation-mcp] daemon replacement not started (${err?.message ?? err}); waiting for the current one`,
    );
    return ensureDaemon(runtimeDir, scriptPath);
  }
  await closed;
  if (await probePort(old.port)) {
    // Closed our socket yet still listening: leave it serving, never spawn
    // beside it. Put its endpoint back so bridges keep using it.
    restoreEndpointFiles(runtimeDir, old);
    releaseDaemonLock(runtimeDir);
    throw new Error(
      `the older browser daemon on port ${old.port} accepted shutdown and closed the connection but still listens; it was left running`,
    );
  }
  // Its own cleanup removed them unless it died mid-drain.
  unlinkEndpointFiles(runtimeDir);
  console.error(
    `[browser-automation-mcp] replaced an older daemon on :${old.port}; spawning this build's daemon`,
  );
  const fresh = await spawnDaemonHoldingLock(runtimeDir, scriptPath, takeoverNonce);
  journalTakeover(runtimeDir, { from: "older_version", oldPort: old.port });
  return fresh;
}

/**
 * Take over a PRE-version daemon (no protocol version, no shutdown request).
 *
 * Proven before this runs: the daemon on `old.port` accepted our token and
 * answered subscribe without a version — it is ours and old. Recipe: take
 * daemon.lock; unlink the endpoint files; find the pid LISTENING on that port
 * from the OS (never the journal); require `--daemon` on its command line;
 * terminate it; wait for the port to close; spawn. On any failed lookup or
 * check the old daemon is left alone, its endpoint files are restored and the
 * lock released, and the error propagates (the bridge then keeps refusing
 * engine requests with daemon_outdated).
 */
export async function takeOverPreVersionDaemon(
  runtimeDir: string,
  scriptPath: string,
  old: Endpoint,
  lookups: {
    findListeningPid: (port: number) => Promise<number | null>;
    commandLineOf: (pid: number) => Promise<string | null>;
  } = { findListeningPid, commandLineOf },
): Promise<Endpoint> {
  mkdirSync(runtimeDir, { recursive: true });
  writeDaemonLock(runtimeDir);
  unlinkEndpointFiles(runtimeDir);
  const giveUp = (why: string): never => {
    restoreEndpointFiles(runtimeDir, old);
    releaseDaemonLock(runtimeDir);
    throw new Error(`pre-version daemon left running: ${why}`);
  };
  const pid = await lookups.findListeningPid(old.port);
  if (!pid) return giveUp(`no process found listening on port ${old.port}`);
  if (pid === process.pid) return giveUp("the port belongs to this process");
  const cmd = await lookups.commandLineOf(pid);
  if (!looksLikeDaemonCommandLine(cmd))
    return giveUp(`process ${pid} on port ${old.port} does not run with --daemon`);
  // The OS lookups can take most of the lock's TTL: refresh it so no other
  // bridge sees a stale lock with no endpoint files and spawns its own build.
  writeDaemonLock(runtimeDir);
  try {
    process.kill(pid);
  } catch (err: any) {
    return giveUp(`could not stop process ${pid} (${err?.message ?? err})`);
  }
  if (!(await waitPortClosed(old.port, OLD_DAEMON_EXIT_MS)))
    return giveUp(`process ${pid} did not release port ${old.port}`);
  console.error(
    `[browser-automation-mcp] took over a pre-version daemon (pid ${pid}, :${old.port}); spawning this build's daemon`,
  );
  const fresh = await spawnDaemonHoldingLock(runtimeDir, scriptPath);
  journalTakeover(runtimeDir, { from: "pre_version", oldPid: pid, oldPort: old.port });
  return fresh;
}
