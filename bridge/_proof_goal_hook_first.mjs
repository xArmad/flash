#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner's requirement: the goal hook must ALWAYS be first among the stop hooks,
 * and must repair its own position whenever another tool rewrites the file.
 *
 * The failure this prevents, seen live: Orca's stop hook ran first, wrote `{}`, and
 * Cursor's single `followup_message` slot was taken - so the judge's "not met" never
 * became a turn.
 *
 *   F1  a goal hook that is second is moved to first
 *   F2  every foreign hook survives unchanged, in its original relative order
 *   F3  a file that is already correct is not rewritten (idempotent)
 *   F4  the hook is added when the file has none
 *   F5  a malformed file is reported, never rewritten
 *   F6  each install state - foreign added, removed, disabled, re-added - leaves the
 *       goal hook first (the "uninstall and reinstall" case)
 *   F7  the real user-level file is currently correct
 *
 * Usage: node bridge/_proof_goal_hook_first.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureGoalHookFirst, goalHookFirst, isGoalHook, withGoalHook } from "./ensure-goal-hook-first.mjs";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const box = fs.mkdtempSync(path.join(os.tmpdir(), "hookfirst-"));
const file = path.join(box, "hooks.json");
const OURS = { type: "command", command: 'node "C:\\\\flash\\\\goal-hook-entry.mjs"', timeout: 300 };
const ORCA = { type: "command", command: "powershell -EncodedCommand AAA", timeout: 10 };
const OTHER = { type: "command", command: "node other-tool.js", timeout: 5 };
const write = (cfg) => fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));

check("F1 a goal hook that is second is moved to first", () => {
  write({ version: 1, hooks: { stop: [ORCA, OURS] } });
  const r = ensureGoalHookFirst({ file });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.changed, true, "it reported no change");
  assert.ok(isGoalHook(read().hooks.stop[0]), "the goal hook is not first after repair");
});

check("F2 every foreign hook survives unchanged, in order", () => {
  write({ version: 1, hooks: { stop: [ORCA, OTHER, OURS] } });
  ensureGoalHookFirst({ file });
  const stops = read().hooks.stop;
  assert.equal(stops.length, 3, "a foreign hook was dropped");
  assert.deepEqual(stops.slice(1), [ORCA, OTHER], "foreign hooks changed or reordered");
});

check("F3 a file that is already correct is not rewritten", () => {
  write({ version: 1, hooks: { stop: [OURS, ORCA] } });
  const before = fs.statSync(file).mtimeMs;
  const r = ensureGoalHookFirst({ file });
  assert.equal(r.changed, false, "it rewrote a correct file");
  assert.equal(fs.statSync(file).mtimeMs, before, "the file was written despite no change needed");
});

check("F4 the hook is added when the file has none", () => {
  write({ version: 1, hooks: { stop: [ORCA] } });
  const r = ensureGoalHookFirst({ file, ensure: true });
  assert.equal(r.ok, true, r.why);
  const stops = read().hooks.stop;
  assert.equal(stops.length, 2, "the foreign hook was lost");
  assert.ok(isGoalHook(stops[0]), `the added hook is not first (first command: ${JSON.stringify(stops[0]?.command)})`);
});

check("F5 a malformed file is reported, never rewritten", () => {
  fs.writeFileSync(file, "{ not json", "utf8");
  const r = ensureGoalHookFirst({ file });
  assert.equal(r.ok, false, "a malformed file was reported as fixed");
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json", "it rewrote a malformed file");
});

check("F6 every install state leaves the goal hook first", () => {
  // The owner's exact sequence: present, absent, disabled, re-installed.
  const states = [
    { name: "foreign present, first", stop: [ORCA, OURS] },
    { name: "foreign removed", stop: [OURS] },
    { name: "foreign disabled (absent), ours second among others", stop: [OTHER, OURS] },
    { name: "foreign reinstalled first", stop: [ORCA, OTHER, OURS] },
  ];
  for (const s of states) {
    write({ version: 1, hooks: { stop: s.stop }, otherHookKinds: { stop: ["preToolUse"] } });
    const r = ensureGoalHookFirst({ file });
    assert.equal(r.ok, true, `${s.name}: ${r.why}`);
    assert.ok(isGoalHook(read().hooks.stop[0]), `${s.name}: goal hook is not first`);
  }
});

check("F7 the real user-level hooks file is correct", () => {
  const real = path.join(os.homedir(), ".cursor", "hooks.json");
  if (!fs.existsSync(real)) {
    console.log("       (no user hooks file on this machine: nothing to verify)");
    return;
  }
  const cfg = JSON.parse(fs.readFileSync(real, "utf8"));
  const stops = cfg.hooks?.stop ?? [];
  const goal = stops.filter(isGoalHook);
  if (!goal.length) {
    console.log("       (no goal hook registered at user level: the workspace file is in use)");
    return;
  }
  assert.ok(isGoalHook(stops[0]), "the real user-level file has the goal hook second");
});

check("F8 withGoalHook and goalHookFirst never mutate their input", () => {
  // Compare by VALUE, not object identity: JSON round-tripping creates new objects,
  // so an identity check passes even when a shared reference was mutated. The real
  // bug this catches is a caller's config changing under it.
  const base = () => ({ version: 1, hooks: { stop: [{ ...ORCA }] }, otherHookKinds: { stop: ["preToolUse"] } });
  const original = base();
  const seen = JSON.stringify(original);

  const once = withGoalHook(original);
  assert.equal(JSON.stringify(original), seen, "withGoalHook mutated its input");
  assert.equal(once.hooks.stop.length, 2, "it did not add the hook");
  assert.ok(isGoalHook(once.hooks.stop[0]), "the added hook is not first");

  const twice = withGoalHook(once);
  assert.equal(twice.hooks.stop.length, 2, "it added the hook twice");

  const unsorted = { version: 1, hooks: { stop: [{ ...ORCA }, { ...OURS }] } };
  const unsortedSeen = JSON.stringify(unsorted);
  const moved = goalHookFirst(unsorted);
  assert.equal(JSON.stringify(unsorted), unsortedSeen, "goalHookFirst mutated its input");
  assert.ok(isGoalHook(moved.config.hooks.stop[0]), "goalHookFirst did not move the hook to first");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal hook first: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
