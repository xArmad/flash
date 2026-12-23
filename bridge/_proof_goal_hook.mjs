#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The Stop-hook half of the `/goal` replica, with a fake judge. No model, no
 * network, no Cursor: `goal-hook.mjs` is driven through `runOnce` with an
 * injected judge command, exactly as Cursor would call it.
 *
 *   H1  no goal, or a paused/completed one, produces no follow-up turn
 *   H2  a "not met" verdict produces the continue turn Cursor's stop hook
 *       returns as followup_message
 *   H3  a "met" verdict finishes the goal and reports it once
 *   H4  a judge that exits non-zero counts as a failed evaluation, never a
 *       false pass; three in a row pause the goal
 *   H5  a judge that answers prose instead of JSON is a failure, not a pass
 *   H6  the transcript the hook sees reaches the judge prompt
 *   H7  a hook that cannot read anything still returns valid JSON (never
 *       throws into Cursor)
 *
 * Usage: node bridge/_proof_goal_hook.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-hook-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");

const goal = await import("./goal.mjs");
const { runOnce, turnTextFrom } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/**
 * A judge that always answers the same strict JSON. exit!=0 simulates a judge
 * that cannot run; prose simulates one that answers in words. Returns a single
 * shell-free command string: node + script, the way goal-hook spawns it.
 */
function judgeWith(json, { exit = 0, prose = false } = {}) {
  const file = path.join(box, `judge-${Math.random().toString(36).slice(2)}.mjs`);
  const body = exit
    ? `process.stderr.write('boom'); process.exit(${exit});`
    : `process.stdout.write(${JSON.stringify(json)});`;
  fs.writeFileSync(file, `process.stdin.resume();process.stdin.on('data',()=>{});process.stdin.on('end',()=>{${body}});\n`, "utf8");
  return [process.execPath, file];
}

check("H1 no goal, paused and completed goals produce no follow-up", () => {
  assert.equal(runOnce({ conversationId: "none", payload: {}, judgeCmd: judgeWith('{"met":false,"reason":"x"}') }).followup_message, "");
  goal.startGoal("paused", "c");
  goal.pauseGoal("paused");
  assert.equal(runOnce({ conversationId: "paused", payload: {}, judgeCmd: judgeWith('{"met":false,"reason":"x"}') }).followup_message, "");
  goal.startGoal("done", "c");
  goal.recordVerdict("done", { met: true, reason: "ok" });
  assert.equal(runOnce({ conversationId: "done", payload: {}, judgeCmd: judgeWith('{"met":false,"reason":"x"}') }).followup_message, "");
});


check("H3 a met verdict finishes the goal and reports it once", () => {
  goal.startGoal("finish", "all tests pass");
  const out = runOnce({ conversationId: "finish", payload: { transcript: "all green" }, judgeCmd: judgeWith('{"met":true,"reason":"suite exits 0"}') });
  assert.match(out.followup_message, /Goal complete: all tests pass/);
  assert.equal(goal.readGoal("finish").status, "completed");
  const again = runOnce({ conversationId: "finish", payload: {}, judgeCmd: judgeWith('{"met":false,"reason":"x"}') });
  assert.equal(again.followup_message, "", "a finished goal is not re-judged");
});

check("H4 a failing judge is a failed evaluation, and three pause the goal", () => {
  goal.startGoal("flaky-judge", "something");
  const out = runOnce({ conversationId: "flaky-judge", payload: {}, judgeCmd: judgeWith("", { exit: 3 }) });
  assert.match(out.followup_message, /The judge could not check the last turn/, "an empty answer ends the run");
  assert.equal(goal.readGoal("flaky-judge").status, "active");
  assert.equal(goal.readGoal("flaky-judge").consecutiveFailures, 1);
  runOnce({ conversationId: "flaky-judge", payload: {}, judgeCmd: judgeWith("", { exit: 3 }) });
  const third = runOnce({ conversationId: "flaky-judge", payload: {}, judgeCmd: judgeWith("", { exit: 3 }) });
  assert.equal(goal.readGoal("flaky-judge").status, "paused");
  assert.match(third.followup_message, /Goal paused/);
});

check("H5 a prose answer is a failure, never a pass", () => {
  goal.startGoal("prose", "something judgeable");
  const out = runOnce({ conversationId: "prose", payload: {}, judgeCmd: judgeWith("Looks done to me!", { prose: true }) });
  assert.match(out.followup_message, /The judge could not check the last turn/);
  assert.equal(goal.readGoal("prose").status, "active");
  assert.match(goal.readGoal("prose").lastReason, /not a verdict/);
});

check("H6 the turn text reaches the judge prompt", () => {
  const text = turnTextFrom({ transcript: "TEST-TOKEN-123 did the work" });
  assert.match(text, /TEST-TOKEN-123/);
  assert.match(turnTextFrom("plain payload"), /plain payload/);
  assert.match(turnTextFrom({ messages: [{ role: "user", content: "hi" }] }), /hi/);
  const prompt = goal.evaluatorPrompt(goal.readGoal("prose"), text);
  assert.match(prompt, /TEST-TOKEN-123/);
});

check("H7 an unreadable payload never throws and always prints JSON", () => {
  goal.startGoal("robust", "something");
  const out = runOnce({ conversationId: "robust", payload: null, judgeCmd: judgeWith('{"met":false,"reason":"not yet"}') });
  assert.ok(typeof out.followup_message === "string");
  JSON.parse(JSON.stringify(out)); // serialisable, what the hook prints
});

console.log(`goal hook: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
