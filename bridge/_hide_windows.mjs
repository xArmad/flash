/**
 * §58e 2026-11-01 — Default `windowsHide: true` for every child the slot spawns.
 *
 * Owner, 07:27Z: "A terminal named the engine launched."
 *
 * Why: since §56b/§58 the slot is spawned `detached: true, stdio: "ignore"`,
 * which on Windows means DETACHED_PROCESS — the slot owns no console. Any
 * console-subsystem grandchild (node.exe, powershell.exe) started without
 * `windowsHide` then gets a brand-new VISIBLE console window. Before §58 the
 * slot inherited the supervisor's hidden console and grandchildren reused it,
 * so this was invisible.
 *
 * Known offenders: the engine's RpcClient (`dist/modes/rpc/rpc-client.js:42`,
 * `spawn("node", [cli, "--mode", "rpc", ...])` with no windowsHide — the
 * window titled "the engine"), and claude-desktop.mjs's PowerShell cookie reads
 * (fixed at the call site earlier). Patching node_modules is undone by every
 * `npm i -g`, and per-call-site fixes miss the next library, so we patch the
 * builtin once: wrap spawn/spawnSync/execFile/execFileSync to default
 * `windowsHide: true` (an explicit `windowsHide: false` still wins), then
 * `syncBuiltinESMExports()` so ESM `import { spawn } from "node:child_process"`
 * bindings in other modules (including the engine's) see the wrapped functions.
 *
 * Idempotent: guarded by a global symbol so hot reloads never double-wrap.
 */
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const FLAG = Symbol.for("reversecursor.hideWindows");

function withHide(opts) {
  if (opts && typeof opts === "object") {
    return "windowsHide" in opts ? opts : { ...opts, windowsHide: true };
  }
  return { windowsHide: true };
}

// Normalise (file, args?, options?, callback?) — args and options are both
// optional, and a function argument is always the callback.
function wrapArgsOptions(fn, { hasCallback }) {
  return function wrapped(file, ...rest) {
    let args;
    let opts;
    let cb;
    if (hasCallback && typeof rest[rest.length - 1] === "function") cb = rest.pop();
    if (Array.isArray(rest[0])) args = rest.shift();
    if (rest.length && (rest[0] == null || typeof rest[0] === "object")) opts = rest.shift();
    const call = [file];
    if (args) call.push(args);
    else call.push([]);
    call.push(withHide(opts));
    if (cb) call.push(cb);
    return fn.apply(this, call);
  };
}

export function installHideWindows() {
  if (process.platform !== "win32") return false;
  if (globalThis[FLAG]) return false;
  globalThis[FLAG] = true;
  childProcess.spawn = wrapArgsOptions(childProcess.spawn, { hasCallback: false });
  childProcess.spawnSync = wrapArgsOptions(childProcess.spawnSync, { hasCallback: false });
  childProcess.execFile = wrapArgsOptions(childProcess.execFile, { hasCallback: true });
  childProcess.execFileSync = wrapArgsOptions(childProcess.execFileSync, { hasCallback: false });
  syncBuiltinESMExports();
  return true;
}

installHideWindows();
