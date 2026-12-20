/**
 * OS lookups for taking over a PRE-version daemon (one that answers subscribe
 * without a protocol version and has no shutdown request).
 *
 * What is already proven before these run: the process on `daemon.port`
 * accepted our runtime-dir token on subscribe, so it is a daemon of this
 * server, and it answered without a version, so it is old. What remains is
 * finding WHICH process that is — never from a journal line (pids are
 * reused), always from the OS: the pid LISTENING on that TCP port, whose
 * command line must carry `--daemon`. Any doubt → leave it alone.
 *
 * Also the process identity behind `daemon.lock` (spawn.ts): a pid plus the
 * OS's creation time for it, so a reused pid never reads as the holder.
 *
 * No dependencies: netstat (Windows), lsof (macOS; Linux first choice), ss
 * (Linux fallback); command lines from PowerShell CIM (Windows), /proc
 * (Linux), ps (macOS).
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const LOOKUP_TIMEOUT_MS = 10_000;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: LOOKUP_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => (err && !stdout ? reject(err) : resolve(String(stdout))),
    );
  });
}

/**
 * `netstat -ano -p TCP` (Windows). Keyed on the address columns, not the
 * state word, which Windows localizes: a listening socket's foreign address
 * is `0.0.0.0:0` / `[::]:0`.
 */
export function parseNetstatListeningPid(out: string, port: number): number | null {
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+)\s+(\S+)\s+(?:\S+\s+)?(\d+)\s*$/i.exec(line);
    if (!m) continue;
    const local = m[1]!;
    const foreign = m[2]!;
    if (!local.endsWith(`:${port}`)) continue;
    if (foreign !== "0.0.0.0:0" && foreign !== "[::]:0" && foreign !== "*:*") continue;
    const pid = Number(m[3]);
    if (pid > 0) return pid;
  }
  return null;
}

/** `lsof -t` output: one pid per line. Exactly one listener expected. */
export function parseLsofPid(out: string): number | null {
  const pids = [...new Set(out.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number))];
  return pids.length === 1 ? pids[0]! : null;
}

/** `ss -ltnpH` (Linux): local address column ends with `:<port>`, pid in users:((…,pid=N,…)). */
export function parseSsListeningPid(out: string, port: number): number | null {
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    if (!cols.some((c, i) => i >= 2 && i <= 4 && c.endsWith(`:${port}`))) continue;
    const m = /pid=(\d+)/.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Does a command line run this server in daemon mode? */
export function looksLikeDaemonCommandLine(cmd: string | null | undefined): boolean {
  return !!cmd && /(^|[\s"'])--daemon([\s"']|$)/.test(cmd);
}

/** The pid LISTENING on 127.0.0.1:<port>, or null when the OS lookup can't tell. */
export async function findListeningPid(port: number): Promise<number | null> {
  try {
    if (process.platform === "win32") {
      return parseNetstatListeningPid(await run("netstat", ["-ano", "-p", "TCP"]), port);
    }
    try {
      return parseLsofPid(await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]));
    } catch (err) {
      if (process.platform !== "linux") throw err;
      return parseSsListeningPid(await run("ss", ["-ltnpH"]), port);
    }
  } catch {
    return null;
  }
}

/**
 * When the OS says process `pid` was created, as an opaque token with no
 * spaces (equal tokens = the same process), or null when the lookup fails or
 * there is no such process. Pids are reused; a pid plus its creation time is
 * not. Windows: CIM CreationDate as FILETIME ticks; Linux: /proc start time
 * (clock ticks since boot, field 22 of /proc/<pid>/stat); macOS: ps lstart.
 */
export async function processStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") {
      const out = await run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CreationDate.ToFileTimeUtc() }`,
      ]);
      const token = out.trim();
      return /^\d+$/.test(token) ? token : null;
    }
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Fields after the parenthesised command name (which may hold spaces).
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const start = rest[19]; // field 22 overall
      return start && /^\d+$/.test(start) ? start : null;
    }
    const out = await run("ps", ["-o", "lstart=", "-p", String(pid)]);
    return out.trim().replace(/\s+/g, "_") || null;
  } catch {
    return null;
  }
}

/** Is a process with this pid running (any owner)? */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

/** A process's full command line, or null when the OS lookup fails. */
export async function commandLineOf(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "win32") {
      const out = await run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
      ]);
      return out.trim() || null;
    }
    if (process.platform === "linux") {
      const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return raw.split("\0").filter(Boolean).join(" ") || null;
    }
    const out = await run("ps", ["-o", "command=", "-p", String(pid)]);
    return out.trim() || null;
  } catch {
    return null;
  }
}
