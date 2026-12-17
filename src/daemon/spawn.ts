/**
 * Daemon-spawn helpers shared by the bridge entry point and the in-bridge
 * recovery path. Race protection (daemon.lock + endpoint-file polling +
 * probePort) is identical for cold start and mid-session recovery — a single
 * implementation serves both.
 *
 * Daemon re-exec auto-selects by whether the entry script exists on disk:
 * direct `process.execPath` re-exec when it does (dev / standalone), else
 * re-enter via the host dispatcher (`MCP_HOST_DISPATCHER`) since the compiled
 * host runs the source from memory. See `ensureDaemon` for the branch.
 */

import { spawn } from "node:child_process";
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
} from "../protocol";
import { commandLineOf, findListeningPid, looksLikeDaemonCommandLine } from "./takeover";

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

export function clearStaleEndpoint(runtimeDir: string): void {
  for (const f of [DAEMON_PORT_FILE, DAEMON_TOKEN_FILE, DAEMON_LOCK_FILE]) {
    try {
      unlinkSync(join(runtimeDir, f));
    } catch {
      /* ignore */
    }
  }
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

export async function ensureDaemon(
  runtimeDir: string,
  scriptPath: string,
): Promise<{ port: number; token: string }> {
  mkdirSync(runtimeDir, { recursive: true });
  const existing = readDaemonEndpoint(runtimeDir);
  // Daemon cleans up its endpoint files on SIGINT/SIGTERM, but a hard kill (reboot,
  // Task Manager, OOM) leaves them behind. Probe before trusting them so we self-heal.
  if (existing) {
    if (await probePort(existing.port)) return existing;
    console.error(
      `[browser-automation-mcp] stale endpoint on :${existing.port}; respawning daemon`,
    );
    clearStaleEndpoint(runtimeDir);
  }

  const lockPath = join(runtimeDir, DAEMON_LOCK_FILE);
  // Lock TTL must cover a full cold start (waitForDaemon budget) so a concurrent starter waits it out instead of double-spawning a daemon that is merely slow on a loaded machine.
  if (
    existsSync(lockPath) &&
    Date.now() - parseInt(readFileSync(lockPath, "utf8"), 10) < 30_000
  ) {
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
): Promise<{ port: number; token: string }> {
  const lockPath = join(runtimeDir, DAEMON_LOCK_FILE);
  writeFileSync(lockPath, String(Date.now()));

  // Redirect daemon output to .runtime/daemon.log so crashes (e.g. EADDRINUSE) are diagnosable.
  const logFd = openSync(join(runtimeDir, "daemon.log"), "a");
  let cmd: string;
  let cmdArgs: string[];
  if (existsSync(scriptPath)) {
    // Dev / standalone: real entry file on disk — re-exec it directly.
    cmd = process.execPath;
    cmdArgs = [scriptPath, "--daemon"];
  } else {
    // Compiled host mode: source is compiled into the host binary and run in
    // memory, so scriptPath is synthetic. Re-enter through the host dispatcher
    // contract — the host injects MCP_HOST_DISPATCHER on every spawned MCP
    // child so sidecar processes can re-invoke themselves by name.
    const dispatcherRaw = process.env.MCP_HOST_DISPATCHER;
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
    cmd = dispatcher[0] ?? "";
    cmdArgs = [...dispatcher.slice(1), "run-mcp", "browser-automation-mcp", "--daemon"];
  }
  const child = spawn(cmd, cmdArgs, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, BROWSER_AUTOMATION_MCP_RUNTIME_DIR: runtimeDir },
  });
  child.unref();

  await waitForDaemon(runtimeDir);
  return (
    readDaemonEndpoint(runtimeDir) ??
    (() => {
      throw new Error("daemon failed to start");
    })()
  );
}

type Endpoint = { port: number; token: string };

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

/** Remove the endpoint files only (clearStaleEndpoint also drops the lock). */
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
 * Replace an OLDER versioned daemon with one from this bridge's build.
 *
 * Takes `daemon.lock` FIRST, so every other bridge that loses its socket when
 * the old daemon exits (old or new build) finds a fresh lock in ensureDaemon
 * and waits for the endpoint instead of racing to spawn its own (an old
 * bridge winning that race would resurrect the old daemon). Once the old
 * daemon accepts the shutdown, its endpoint files are unlinked at once (not
 * left to its own cleanup), it is given 10 s to close its port, and only then
 * is the new daemon spawned — never into EADDRINUSE.
 *
 * If the shutdown is refused because another bridge is already replacing it,
 * fall back to the ordinary ensureDaemon wait.
 */
export async function replaceDaemon(
  runtimeDir: string,
  scriptPath: string,
  old: Endpoint,
  requestShutdown: () => Promise<void>,
  exitWaitMs = OLD_DAEMON_EXIT_MS,
): Promise<Endpoint> {
  mkdirSync(runtimeDir, { recursive: true });
  const lockPath = join(runtimeDir, DAEMON_LOCK_FILE);
  writeFileSync(lockPath, String(Date.now()));
  try {
    await requestShutdown();
  } catch (err: any) {
    console.error(
      `[browser-automation-mcp] daemon replacement not started (${err?.message ?? err}); waiting for the current one`,
    );
    return ensureDaemon(runtimeDir, scriptPath);
  }
  unlinkEndpointFiles(runtimeDir);
  if (!(await waitPortClosed(old.port, exitWaitMs))) {
    // Accepted but still listening: leave it serving, never spawn into a
    // bound port. Put its endpoint back so bridges keep using it.
    restoreEndpointFiles(runtimeDir, old);
    unlinkQuiet(lockPath);
    throw new Error(
      `the older browser daemon on port ${old.port} accepted shutdown but did not exit within ${Math.round(exitWaitMs / 1000)}s; it was left running`,
    );
  }
  console.error(
    `[browser-automation-mcp] replaced an older daemon on :${old.port}; spawning this build's daemon`,
  );
  const fresh = await spawnDaemonHoldingLock(runtimeDir, scriptPath);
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
  const lockPath = join(runtimeDir, DAEMON_LOCK_FILE);
  writeFileSync(lockPath, String(Date.now()));
  unlinkEndpointFiles(runtimeDir);
  const giveUp = (why: string): never => {
    restoreEndpointFiles(runtimeDir, old);
    unlinkQuiet(lockPath);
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
  writeFileSync(lockPath, String(Date.now()));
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
