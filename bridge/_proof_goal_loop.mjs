#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The full loop, as one run: a goal is set, its evidence is recorded, a stop
 * with NO turn text judges from the evidence (the live failure at 08:48), the
 * obligation survives a re-judged turn, and completion is reached by evidence.
 *
 *   L1  a goal with recorded evidence and no turn text -> met, completed
 *   L2  a goal with no evidence and no turn text -> not met, and the reason
 *       says what is missing (never a silent pass)
 *   L3  `goal.mjs evidence <conv> <text>` records it (what the agent runs)
 *   L4  check history accumulates on the goal (for status and for the judge)
 *   L5  the judge prompt carries the objective and the evidence, not a stale turn
 *
 * Usage: node bridge/_proof_goal_loop.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-loop-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const goal = await import("./goal.mjs");
const { runOnce } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

function judge(json) {
  const file = path.join(box, `j-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(json)}));\n`, "utf8");
  return [process.execPath, file];
}

check("L1 evidence + no turn text -> met and completed", () => {
  goal.startGoal("conv-ok", "the build is green");
  goal.recordEvidence("conv-ok", "npm run build exited 0 at 10:02; tests 83/83 passed.");
  const out = runOnce({ conversationId: "conv-ok", payload: { hook_event_name: "Stop" }, judgeCmd: judge('{"met": true, "reason": "the recorded build and test evidence covers the condition"}') });
  assert.match(out.followup_message, /Goal complete: the build is green/);
  assert.equal(goal.readGoal("conv-ok").status, "completed");
});

check("L2 no evidence + no turn text -> not met, and never a silent pass", () => {
  goal.startGoal("conv-empty", "something verifiable");
  const out = runOnce({ conversationId: "conv-empty", payload: { hook_event_name: "Stop" }, judgeCmd: judge('{"met": false, "reason": "no evidence was recorded for the condition"}') });
  assert.match(out.followup_message, /Continue working toward the active thread goal/);
  assert.match(out.followup_message, /no evidence was recorded/);
  assert.equal(goal.readGoal("conv-empty").status, "active");
});

check("L3 goal.mjs evidence records it from the command line", () => {
  goal.startGoal("conv-cli", "a condition");
  const cli = path.join(HERE, "goal.mjs");
  const res = spawnSync(process.execPath, [cli, "evidence", "conv-cli", "npm test exited 0; three runs, all green"], { encoding: "utf8", env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR } });
  assert.equal(res.status, 0, res.stderr);
  assert.match(goal.readGoal("conv-cli").evidence, /three runs, all green/);
});

check("L4 check history accumulates on the goal", () => {
  goal.startGoal("conv-hist", "two checks");
  goal.recordVerdict("conv-hist", { met: false, reason: "first: one failing" });
  goal.recordVerdict("conv-hist", { met: false, reason: "second: still one failing" });
  const g = goal.readGoal("conv-hist");
  assert.equal(g.checks.length, 2);
  assert.equal(g.turnsEvaluated, 2);
  assert.match(g.checks[1].reason, /still one failing/);
});

check("L5 the judge prompt carries objective + evidence", () => {
  const g = goal.readGoal("conv-cli");
  const text = goal.evidenceText(g);
  assert.match(text, /a condition/);
  assert.match(text, /three runs, all green/);
  const prompt = goal.evaluatorPrompt(g, text);
  assert.match(prompt, /CONDITION:\na condition/);
  assert.match(prompt, /three runs, all green/);
});

console.log(`goal loop: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
