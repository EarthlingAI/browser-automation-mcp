// Role file. This checked-in stub (an empty object) means "the user's own
// Chrome": the extension behaves exactly as it always has.
//
// A host application that runs its own browser loads a byte copy of this
// folder into it and OVERWRITES this file in that copy with:
//   export default {role: "engine"};
// optionally with a build marker of its choosing, which the worker reports as
// `__browserAutomationHost.build` (see README "Host browser contract"):
//   export default {role: "engine", build: "<host build marker>"};
// and writes `host.json` beside it (token, identity, relay port, endpoints —
// see README "Host browser contract"), which is read at runtime, never here.
//
// It is a static import (MV3 module service workers cannot use dynamic
// import()), so the role is known synchronously when the worker evaluates and
// the guard is in force before any event can fire.
export default {};
