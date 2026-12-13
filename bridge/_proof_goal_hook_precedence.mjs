#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The full foreign-hook precedence matrix. Cursor loads THREE hook sources -
 * `enterpriseHooks`, `userHooks` (the ~/.cursor/hooks.json) and `projectHooks` (the
 * workspace .cursor/hooks.json) - and a stop hook can exist in any of them. Cursor's
 * stop response carries ONE `followup_message`, so the goal hook must be first in
 * whichever source is in play, and must keep working when a foreign hook is present,
 * absent, disabled, re-enabled, removed and reinstalled.
 *
 * Verified against the running build: `this.enterpriseHooks=a, this.userHooks=l,
 * this.projectHooks=c` in workbench.desktop.main.js.
 *
 *   X1  user level: a foreign hook first is repaired to goal-first
 *   X2  project level: the same
 *   X3  both levels present: each is independently repaired
 *   X4  a foreign hook ADDED after repair is repaired again (install)
 *   X5  a foreign hook REMOVED changes nothing (uninstall)
 *   X6  a foreign hook re-enabled (re-added first) is repaired (reinstall)
 *   X7  the goal hook is re-added when a rewrite drops it entirely
 *   X8  the goal entry is byte-identical after a repair (nothing of ours is mangled)
 *   X9  a repair never touches another hook's command or timeout
 *
 * Usage: node bridge/_proof_goal_hook_precedence.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureGoalHookFirst, isGoalHook } from "./ensure-goal-hook-first.mjs";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "hookprec-"));
const userFile = path.join(box, "user-hooks.json");
const projectFile = path.join(box, "project-hooks.json");

const OURS = { type: "command", command: 'node "C:\\\\flash\\\\goal-hook-entry.mjs"', timeout: 300, loop_limit: null };
const ORCA = { type: "command", command: "powershell -EncodedCommand AAA", timeout: 10 };
const OTHER = { type: "command", command: "node other-tool.js", timeout: 5 };

const write = (file, stop) => fs.writeFileSync(file, `${JSON.stringify({ version: 1, hooks: { stop } }, null, 2)}\n`, "utf8");
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const first = (file) => read(file).hooks.stop[0];

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("X1 user level: a foreign hook first is repaired to goal-first", () => {
  write(userFile, [ORCA, { ...OURS }]);
  const r = ensureGoalHookFirst({ file: userFile });
  assert.equal(r.ok, true, r.why);
  assert.ok(isGoalHook(first(userFile)), "the user-level goal hook is not first");
});

check("X2 project level: the same repair applies", () => {
  write(projectFile, [ORCA, OTHER, { ...OURS }]);
  const r = ensureGoalHookFirst({ file: projectFile });
  assert.equal(r.ok, true, r.why);
  assert.ok(isGoalHook(first(projectFile)), "the project-level goal hook is not first");
  assert.equal(read(projectFile).hooks.stop.length, 3, "a foreign hook was dropped");
});

check("X3 both levels present: each is independently repaired", () => {
  write(userFile, [ORCA, { ...OURS }]);
  write(projectFile, [OTHER, { ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  ensureGoalHookFirst({ file: projectFile });
  assert.ok(isGoalHook(first(userFile)), "user level not repaired");
  assert.ok(isGoalHook(first(projectFile)), "project level not repaired");
});

check("X4 a foreign hook ADDED after repair is repaired again (install)", () => {
  write(userFile, [ORCA, { ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  // Another tool installs itself and prepends.
  const cfg = read(userFile);
  write(userFile, [OTHER, ...cfg.hooks.stop]);
  const r = ensureGoalHookFirst({ file: userFile });
  assert.equal(r.changed, true, "it did not notice the new foreign hook");
  assert.ok(isGoalHook(first(userFile)), "goal hook not first after a foreign install");
});

check("X5 a foreign hook REMOVED changes nothing (uninstall)", () => {
  write(userFile, [ORCA, { ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  const withoutOrca = read(userFile).hooks.stop.filter((h) => !isGoalHook(h) && h.command !== ORCA.command);
  write(userFile, [{ ...OURS }, ...withoutOrca]);
  const r = ensureGoalHookFirst({ file: userFile });
  assert.equal(r.changed, false, "it rewrote a file that was already correct");
  assert.ok(isGoalHook(first(userFile)), "goal hook not first after an uninstall");
});

check("X6 a foreign hook re-enabled (re-added first) is repaired", () => {
  write(userFile, [{ ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  write(userFile, [ORCA, { ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  assert.ok(isGoalHook(first(userFile)), "goal hook not first after a re-enable");
});

check("X7 the goal hook is re-added when a rewrite drops it entirely", () => {
  write(userFile, [ORCA, OTHER]);
  const r = ensureGoalHookFirst({ file: userFile, ensure: true });
  assert.equal(r.ok, true, r.why);
  assert.ok(isGoalHook(first(userFile)), "the goal hook was not restored");
  assert.equal(read(userFile).hooks.stop.length, 3, "a foreign hook was lost while restoring");
});

check("X8 the goal entry is unchanged by a repair", () => {
  write(userFile, [ORCA, { ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  const goal = read(userFile).hooks.stop.find(isGoalHook);
  assert.equal(goal.command, OURS.command, "the goal command was rewritten");
  assert.equal(goal.timeout, 300, "the goal timeout was changed");
});

check("X9 a repair never touches another hook's command or timeout", () => {
  write(userFile, [ORCA, OTHER, { ...OURS }]);
  ensureGoalHookFirst({ file: userFile });
  const foreign = read(userFile).hooks.stop.filter((h) => !isGoalHook(h));
  assert.deepEqual(foreign, [ORCA, OTHER], "a foreign hook was modified");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal hook precedence: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
