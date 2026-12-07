#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The `/goal` replica, driven directly. No Cursor, no model, no network.
 *
 *   G1  the grammar: "/goal <condition>", "/goal", pause/resume/status/clear
 *       plus Claude Code's aliases (stop, off, reset, none, cancel)
 *   G2  one goal per conversation; a new /goal replaces the old
 *   G3  a verdict of not-met keeps it active and yields a "continue" turn
 *   G4  met and impossible finish and clear it (the next status says so)
 *   G5  three failed evaluations in a row pause it, as in Claude Code
 *   G6  the evaluator prompt carries the condition and the turn, and the
 *       verdict parser accepts only strict JSON with a boolean "met"
 *   G7  every change is in events.jsonl nobody can lose the history
 *   G8  a goal file for one conversation never leaks into another
 *
 * Usage: node bridge/_proof_goal_replica.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-replica-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");

const g = await import("./goal.mjs");
let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("G1 the /goal grammar and Claude Code's aliases", () => {
  assert.deepEqual(g.parseGoalText("/goal all tests pass"), { type: "set", condition: "all tests pass" });
  assert.deepEqual(g.parseGoalText("/goal"), { type: "status" });
  assert.deepEqual(g.parseGoalText("/goal status"), { type: "status" });
  assert.deepEqual(g.parseGoalText("/goal pause"), { type: "pause" });
  assert.deepEqual(g.parseGoalText("/goal resume"), { type: "resume" });
  for (const alias of g.CLEAR_ALIASES) assert.deepEqual(g.parseGoalText(`/goal ${alias}`), { type: "clear" }, alias);
  // "clear the cache" is a condition, not the clear command
  assert.deepEqual(g.parseGoalText("/goal clear the build cache and rebuild"), { type: "set", condition: "clear the build cache and rebuild" });
  // not a goal at all
  assert.equal(g.parseGoalText("please /goal later"), null);
  assert.equal(g.parseGoalText("/goals"), null);
});

check("G2 one goal per conversation; a new /goal replaces the old", () => {
  const a = g.startGoal("conv-a", "first condition", { now: 1 });
  assert.equal(a.status, "active");
  const b = g.startGoal("conv-a", "second condition", { now: 2 });
  assert.equal(b.condition, "second condition");
  assert.equal(g.readGoal("conv-a").condition, "second condition");
  assert.equal(g.readGoal("conv-b"), null);
});

check("G3 not-met keeps it active and yields a continue turn", () => {
  g.startGoal("conv-c", "every test passes", { now: 10 });
  const after = g.recordVerdict("conv-c", { met: false, reason: "three tests still fail" }, { now: 20 });
  assert.equal(after.status, "active");
  assert.equal(after.turnsEvaluated, 1);
  const turn = g.followupFor(after);
  assert.match(turn, /Continue working toward the active thread goal/);
  assert.match(turn, /every test passes/);
  assert.match(turn, /three tests still fail/);
  assert.match(turn, /do not redefine success/);
});

check("G4 met and impossible finish the goal", () => {
  g.startGoal("conv-met", "lint is clean", { now: 30 });
  const met = g.recordVerdict("conv-met", { met: true, reason: "lint exited 0" }, { now: 40 });
  assert.equal(met.status, "completed");
  assert.match(g.followupFor(met), /Goal complete: lint is clean/);
  assert.equal(g.goalSummary("conv-met").active, false);
  g.startGoal("conv-imp", "the vendor publishes the API", { now: 50 });
  const imp = g.recordVerdict("conv-imp", { met: false, impossible: true, reason: "the API does not exist upstream" }, { now: 60 });
  assert.equal(imp.status, "impossible");
  assert.match(g.followupFor(imp), /Goal judged impossible/);
});

check("G5 three failed evaluations in a row pause it", () => {
  g.startGoal("conv-fail", "something judgeable", { now: 70 });
  g.recordFailure("conv-fail", "judge timed out", { now: 71 });
  g.recordFailure("conv-fail", "judge timed out", { now: 72 });
  assert.equal(g.readGoal("conv-fail").status, "active");
  const third = g.recordFailure("conv-fail", "judge timed out", { now: 73 });
  assert.equal(third.status, "paused");
  assert.match(g.followupFor(third), /Goal paused/);
});

check("G6 the evaluator contract and a strict verdict parser", () => {
  const goal = g.readGoal("conv-c");
  const prompt = g.evaluatorPrompt(goal, "I fixed two of the three failing tests.");
  assert.match(prompt, /CONDITION:\nevery test passes/);
  assert.match(prompt, /LATEST TURN:\nI fixed two of the three failing tests\./);
  assert.match(prompt, /JSON object/);
  assert.deepEqual(g.parseVerdict('{"met": true, "reason": "green"}'), { met: true, impossible: false, reason: "green" });
  assert.deepEqual(g.parseVerdict('sure: {"met": false, "impossible": true, "reason": "blocked"} thanks'), { met: false, impossible: true, reason: "blocked" });
  assert.equal(g.parseVerdict('{"met": "yes"}'), null);
  assert.equal(g.parseVerdict("looks done to me"), null);
  assert.equal(g.parseVerdict(""), null);
});

check("G7 every change is in events.jsonl", () => {
  const file = path.join(process.env.FLASH_GOAL_DIR, "events.jsonl");
  const events = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const types = events.map((e) => e.type);
  for (const want of ["set", "judged", "finished:completed", "finished:impossible", "pause", "judge-error"]) {
    assert.ok(types.includes(want), `missing event ${want} (have ${[...new Set(types)].join(",")})`);
  }
});

check("G8 one conversation's goal never leaks into another", () => {
  g.startGoal("conv-x", "x condition", { now: 80 });
  g.startGoal("conv-y", "y condition", { now: 81 });
  assert.notEqual(g.goalFile("conv-x"), g.goalFile("conv-y"));
  g.recordVerdict("conv-x", { met: true, reason: "done" }, { now: 82 });
  assert.equal(g.readGoal("conv-x").status, "completed");
  assert.equal(g.readGoal("conv-y").status, "active");
  assert.match(g.goalSummary("conv-y").says, /goal active/);
  // Dot segments in a conversation id cannot escape the goal folder.
  const escaped = g.goalFile("..\\..\\evil");
  assert.ok(path.resolve(escaped).startsWith(path.resolve(process.env.FLASH_GOAL_DIR)), escaped);
});

console.log(`goal replica: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
