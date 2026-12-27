/**
 * Internal surface exposed only to the test harness in `scripts/tests/`.
 * The production MCP bundle does not import this file — it exists solely so
 * Node's `--test` runner can exercise pure helpers without standing up a
 * daemon or extension.
 *
 * Re-export anything tests need here. Never import this from runtime code.
 */

export { prune, type RawNode, type PrunedNode } from "./snapshot/prune";
export { distill } from "./snapshot/distill";
export { serializeTree } from "./snapshot/serialize";
export { serializeDiff } from "./snapshot/diff";
export { windowTree } from "./snapshot/window";
export { parseRef, formatRef, compareRefs } from "./snapshot/ref";
export { BridgeSession } from "./bridge/session";
export {
  toolResult,
  toolError,
  populateRefs,
  mergeRefsIntoRegistry,
  resolveRef,
  refNeedsVerification,
  nearbyRefsError,
  execOnLeasedTab,
  replaySnapshot,
  updateSnapshotParams,
  type ImagePayload,
} from "./bridge/registry";
export { registerTabTools } from "./bridge/tools/tabs";
export { registerObserveTools } from "./bridge/tools/observe";
export { registerInteractTools } from "./bridge/tools/interact";
export { registerNetTools } from "./bridge/tools/net";
export { coerceToArray, coerceLiteralNumber, coerceBoolean } from "./bridge/tools/coerce";
export {
  resolveSavePath,
  resolveTreeSavePath,
  getOutputsDir,
  saveToPathSchema,
  saveTreeToPathSchema,
  writeText,
  writeBase64,
  pruneAutoSaved,
  AUTO_SAVED_NAME_RE,
  AUTO_SAVED_MAX_AGE_MS,
  AUTO_SAVED_MAX_FILES,
  TREE_EXTS,
} from "./bridge/tools/save";
export { VISUAL_CONSTANTS } from "./bridge/tools/visual";
export { computeDrawStroke } from "./bridge/tools/containment";
export { runUnifiedCapture, type CaptureOpts, type CaptureResult } from "./bridge/tools/capture";
export { BUILD_STAMP, SERVER_INSTRUCTIONS, serverInstructions, parseDefaultBrowser } from "./bridge/meta";
export { inferExtTimeout, extTimeoutError, USER_HELD_MESSAGE } from "./daemon/timeouts";
export {
  BrowserIndex,
  TAB_ID_STRIDE,
  parseBrowserParam,
  reachableKeys,
  resolveChoice,
  globalizeResult,
  globalizeEnv,
  globalizeRefusal,
  hostMatches,
} from "./daemon/browsers";
export {
  DAEMON_PROTOCOL_VERSION,
  BROWSER_EXTENSION_ORIGIN,
  DAEMON_HANDOFF_FILE,
  DAEMON_DRAINING_MESSAGE,
  TAKEOVER_NONCE_ENV,
} from "./protocol";
export { DaemonClient } from "./bridge/client";
export { printedBy, seenUserText } from "./snapshot/seen";
export { pageKind, reduceResult, reduceEnv } from "./bridge/other-tabs";
export { HOST_BROWSER_START_LIMIT_MS, mayTargetEngine, targetsEngine, parseWakeUrl, wakeHostBrowser } from "./bridge/wake";
export {
  replaceDaemon,
  ensureDaemon,
  takeOverPreVersionDaemon,
  daemonLockHeld,
  parseDaemonLock,
  refreshDaemonLockTimestamp,
  daemonCommand,
  launchDaemon,
  DAEMON_LAUNCH_FLAG,
} from "./daemon/spawn";
export { takeTakeoverHandoff, writeTakeoverHandoff } from "./daemon/handoff";
export {
  parseNetstatListeningPid,
  parseLsofPid,
  parseSsListeningPid,
  looksLikeDaemonCommandLine,
  findListeningPid,
  commandLineOf,
  processStartTime,
  pidAlive,
} from "./daemon/takeover";
