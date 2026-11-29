/**
 * @proof-kind offline
 * §128 2026-11-13 — Flash can reclaim Cursor memory without another blind
 * window reload.
 *
 * Cursor 3.13.10 grew a helper extension host to ~3 GB. The update to 3.30.8
 * is the root fix; this proof pins the supported in-app actions that remain
 * for a leak that grows again:
 *   - restart the extension host (reclaims the leak without a full reload)
 *   - reload the window (reclaims renderer + extension host)
 *   - open Cursor's Process Explorer to identify the hog
 *
 * No real window, command, timer, or network is touched.
 */
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const fakeVscode = {
  workspace: { getConfiguration: () => ({ get: () => "" }) },
};
const load = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === "vscode") return fakeVscode;
  return load.call(this, request, parent, isMain);
};
let extension;
try {
  extension = require("./flash-switch/extension.js");
} finally {
  Module._load = load;
}

const internals = extension._reclaimInternals;
assert.ok(internals, "flash.reclaim internals are exported");
assert.equal(internals.RECLAIM_COMMAND, "flash.reclaim");
assert.equal(internals.extensionHostRssMb({ rss: 300 * 1024 * 1024 }), 300);

const item = (items, action) => items.find((entry) => entry.action === action);

// R1 — Restart Extension Host is the first, least disruptive action.
{
  const calls = [];
  const result = await internals.reclaimCursorRam({
    showQuickPick: async (items) => item(items, "restart"),
    showWarningMessage: async (_message, _options, confirm) => confirm,
    executeCommand: async (id) => calls.push(id),
  });
  assert.equal(result.action, "restart");
  assert.deepEqual(calls, ["workbench.action.restartExtensionHost"]);
}

// R2 — Reload Window is confirmed, and cancelling runs nothing.
{
  const calls = [];
  const cancelled = await internals.reclaimCursorRam({
    showQuickPick: async (items) => item(items, "reload"),
    showWarningMessage: async () => undefined,
    executeCommand: async (id) => calls.push(id),
  });
  assert.equal(cancelled.action, "cancelled");
  assert.deepEqual(calls, []);

  const confirmed = await internals.reclaimCursorRam({
    showQuickPick: async (items) => item(items, "reload"),
    showWarningMessage: async (_message, _options, confirm) => confirm,
    executeCommand: async (id) => calls.push(id),
  });
  assert.equal(confirmed.action, "reload");
  assert.deepEqual(calls, ["workbench.action.reloadWindow"]);
}

// R3 — The diagnostic action uses Cursor's real command id.
{
  const calls = [];
  const result = await internals.reclaimCursorRam({
    showQuickPick: async (items) => item(items, "explorer"),
    showWarningMessage: async () => {
      throw new Error("explorer must not ask for confirmation");
    },
    executeCommand: async (id) => calls.push(id),
  });
  assert.equal(result.action, "explorer");
  assert.deepEqual(calls, ["workbench.action.openProcessExplorer"]);
}

// R4 — A 2 GB extension host warns once, and its button restarts the host.
{
  const prompts = [];
  const calls = [];
  const guard = internals.startMemoryGuard({
    intervalMs: 5,
    thresholdMb: 2048,
    memory: () => ({ rss: 3140 * 1024 * 1024 }),
    showWarningMessage: async (...args) => {
      prompts.push(args[0]);
      return "Restart Extension Host";
    },
    executeCommand: async (id) => calls.push(id),
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  guard.dispose();
  assert.equal(prompts.length, 1, `warning count was ${prompts.length}`);
  assert.match(prompts[0], /3140 MB/);
  assert.deepEqual(calls, ["workbench.action.restartExtensionHost"]);
}

// R5 — A healthy extension host is silent, and dispose stops the timer.
{
  let prompts = 0;
  const guard = internals.startMemoryGuard({
    intervalMs: 5,
    thresholdMb: 2048,
    memory: () => ({ rss: 300 * 1024 * 1024 }),
    showWarningMessage: async () => {
      prompts += 1;
      return "Later";
    },
    executeCommand: async () => {},
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  guard.dispose();
  assert.equal(prompts, 0);
}

// R6 — The command is contributed by the extension manifest.
{
  const pkg = JSON.parse(readFileSync(new URL("./flash-switch/package.json", import.meta.url), "utf8"));
  const commands = pkg.contributes?.commands || [];
  assert.ok(commands.some((entry) => entry.command === "flash.reclaim"),
    "package.json does not contribute flash.reclaim");
}

console.log("§128 Flash reclaim: 6/6 passed");
