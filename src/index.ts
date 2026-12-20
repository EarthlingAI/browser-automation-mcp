/**
 * Entry point.
 *   --daemon        : run the singleton daemon (started by the launcher below).
 *   --daemon-launch : launcher — start the daemon detached, then exit, so the
 *                     daemon is no descendant of the bridge that needed it.
 *   default         : run a per-agent MCP bridge over stdio; lazy-spawns the daemon.
 *
 * Optional flags:
 *   --agent <label>   Human-readable agent label surfaced in lease records.
 */

import { join } from "node:path";
import { startDaemon } from "./daemon/server";
import {
  DAEMON_LAUNCH_FLAG,
  ensureDaemon,
  launchDaemon,
  replaceDaemon,
  takeOverPreVersionDaemon,
} from "./daemon/spawn";
import { startBridge } from "./bridge/mcp";
import { parseWakeUrl } from "./bridge/wake";
import { parseDefaultBrowser } from "./bridge/meta";

/**
 * Resolution order:
 *   1. BROWSER_AUTOMATION_MCP_RUNTIME_DIR — explicit override (test harnesses only).
 *   2. %LOCALAPPDATA%\browser-automation-mcp  (Windows)
 *   3. $XDG_STATE_HOME / ~/.local/state / ~/Library/Application Support (Unix/macOS)
 *   4. <package>/.runtime — fallback for `node dist/index.js --daemon` smoke tests.
 */
function resolveRuntimeDir(): string {
  if (process.env.BROWSER_AUTOMATION_MCP_RUNTIME_DIR)
    return process.env.BROWSER_AUTOMATION_MCP_RUNTIME_DIR;
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (process.platform === "win32") {
    const base =
      process.env.LOCALAPPDATA ??
      (home ? join(home, "AppData", "Local") : null);
    if (base) return join(base, "browser-automation-mcp");
  } else if (process.platform === "darwin") {
    if (home)
      return join(
        home,
        "Library",
        "Application Support",
        "browser-automation-mcp",
      );
  } else {
    const base =
      process.env.XDG_STATE_HOME ??
      (home ? join(home, ".local", "state") : null);
    if (base) return join(base, "browser-automation-mcp");
  }
  return join(__dirname, "..", ".runtime");
}

async function main(): Promise<void> {
  const runtimeDir = resolveRuntimeDir();
  const args = process.argv.slice(2);
  if (args.includes(DAEMON_LAUNCH_FLAG)) {
    launchDaemon(process.argv[1]!); // exits once the daemon is running
    return;
  }
  if (args.includes("--daemon")) {
    await startDaemon(runtimeDir);
    await new Promise<void>(() => {}); // run forever
    return;
  }

  const agentIdx = args.indexOf("--agent");
  const agentLabel = agentIdx >= 0 ? args[agentIdx + 1] : undefined;

  // BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID unlocks this bridge's own engine browser
  // (`engine:<hostBrowserId>`); absent, the bridge reaches the user's Chrome only.
  const hostBrowserId = process.env.BROWSER_AUTOMATION_MCP_HOST_BROWSER_ID?.trim() || undefined;
  // BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER: where a call that names no browser
  // goes. An invalid value stops the bridge here, before anything starts.
  const defaultBrowser = parseDefaultBrowser(process.env.BROWSER_AUTOMATION_MCP_DEFAULT_BROWSER, hostBrowserId);

  const scriptPath = process.argv[1]!;
  const endpoint = await ensureDaemon(runtimeDir, scriptPath);
  // BROWSER_AUTOMATION_MCP_HOST_WAKE_URL: the host's route that starts its
  // browser on demand (bridge/wake.ts). Only meaningful with a host browser id.
  const hostWakeUrl = hostBrowserId ? parseWakeUrl(process.env.BROWSER_AUTOMATION_MCP_HOST_WAKE_URL) : undefined;
  await startBridge({
    agentLabel,
    endpoint,
    hostBrowserId,
    hostWakeUrl,
    defaultBrowser,
    ensureDaemonFn: () => ensureDaemon(runtimeDir, scriptPath),
    replaceDaemonFn: (old, requestShutdown) =>
      replaceDaemon(runtimeDir, scriptPath, old, requestShutdown),
    takeOverPreVersionFn: (old) => takeOverPreVersionDaemon(runtimeDir, scriptPath, old),
  });
}

main().catch((err) => {
  console.error("[browser-automation-mcp]", err);
  process.exit(1);
});
