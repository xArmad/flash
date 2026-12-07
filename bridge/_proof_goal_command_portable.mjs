#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * "/goal works here but /judge only elsewhere" was caused by the user-level
 * /goal file being missing, and the installer would have written a stub that
 * hardcoded `node bridge/goal.mjs` (wrong in every other repo). The fix must be
 * proven, not assumed:
 *
 *   F1  installing writes BOTH the user-level and workspace goal.md
 *   F2  the user-level text is the full command, not the old `/goal $ARGUMENTS` stub
 *   F3  every command path resolves <flash> portably (FLASH_ROOT, workspace, Documents)
 *   F4  no bare `node bridge/goal.mjs` remains, which only works in this repo
 *   F5  a second install changes nothing (idempotent, so the two copies cannot drift)
 *   F6  /goal and /judge both land at user level together
 *
 * Uses a sandbox home and root: the owner's real command files are untouched.
 *
 * Usage: node bridge/_proof_goal_command_portable.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installGoalCommand } from "./_install_goal_command.mjs";
import { installJudgeCommand } from "./_install_judge_command.mjs";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cmd-home-"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmd-root-"));
const userGoal = path.join(home, ".cursor", "commands", "goal.md");
const wsGoal = path.join(root, ".cursor", "commands", "goal.md");

check("F1 installing writes both the user-level and workspace goal.md", () => {
  installGoalCommand({ root, home });
  assert.ok(fs.existsSync(userGoal), `missing ${userGoal}`);
  assert.ok(fs.existsSync(wsGoal), `missing ${wsGoal}`);
});

check("F2 the user-level text is the full command, not the old stub", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.ok(!/^\/goal \$ARGUMENTS\s*$/m.test(text), "it is still the stub");
  for (const must of ["set-any pending", "evidence pending", "Goal active", "FLASH_ROOT"]) {
    assert.ok(text.includes(must), `missing: ${must}`);
  }
  assert.ok(text.length > 1500, `suspiciously short: ${text.length} chars`);
});

check("F3 command paths resolve <flash> portably", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.match(text, /FLASH_ROOT/);
  assert.match(text, /Documents\\\\reversecursor|Documents\\reversecursor/);
  // Only the invocations count: lines whose command is `node ... goal.mjs`. Prose
  // that happens to mention the file name is not a command and must not be judged.
  const calls = text.split("\n").filter((l) => /node\s+"[^"]*goal\.mjs"/.test(l));
  assert.ok(calls.length >= 4, `expected several invocations, found ${calls.length}`);
  for (const line of calls) {
    if (!line.includes("<flash>")) throw new Error(`a call does not use <flash>: ${line.trim()}`);
  }
});

check("F4 no bare 'node bridge/goal.mjs' remains", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.ok(!/node bridge\/goal\.mjs/.test(text), "a repo-relative path survived");
});

check("F5 a second install changes nothing (no drift)", () => {
  const before = fs.readFileSync(userGoal, "utf8");
  const again = installGoalCommand({ root, home });
  assert.deepEqual(again.written, [], `rewrote: ${JSON.stringify(again.written)}`);
  assert.equal(fs.readFileSync(userGoal, "utf8"), before);
});

check("F6 /goal and /judge both land at user level", () => {
  installJudgeCommand({ root, home });
  const files = fs.readdirSync(path.join(home, ".cursor", "commands")).sort();
  assert.deepEqual(files, ["goal.md", "judge.md"], files.join(","));
});

fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(root, { recursive: true, force: true });

console.log(`goal command portable: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
