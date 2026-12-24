#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The distinction the owner was caught by: a goal went `paused` with the reason
 * "stopped by you" when they had pressed nothing - they had simply sent a new
 * prompt while a turn was running. Cursor records BOTH an owner Stop and an
 * interrupted turn as `turn_ended: aborted`, so the status alone cannot decide;
 * only the reason names the owner.
 *
 *   S1  the owner's Stop (reason user_stopped_generation) PAUSES the goal
 *   S2  an interrupted turn (aborted, no owner reason) SKIPS and stays active
 *   S3  a bare aborted status with no transcript does not pause
 *   S4  a genuine error is not a stop: the goal stays active
 *   S5  a clean turn is judged and followed up
 *   S6  a paused goal records WHY it stayed quiet, instead of returning in silence
 *   S7  the owner's own message ended the turn: quiet, whichever status Cursor
 *       names, and the goal goes on after the turn that answers it
 *
 * Usage: node bridge/_proof_goal_stop_vs_interrupt.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-stopx-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");
process.env.FLASH_GOAL_ROOT = box;
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");
const WS = ["C:\\proj\\stopx"];

const judgeFile = path.join(box, "j.mjs");
fs.writeFileSync(judgeFile, `process.stdout.write(JSON.stringify({met:false,reason:"not yet"}))`, "utf8");
const judge = [process.execPath, judgeFile];

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** Run one stop and return the resulting goal plus the follow-up. */
function turn(chat, { payload, txStatus, txReason, bind = true } = {}) {
  const dir = path.join(box, `tr-${chat}`);
  fs.mkdirSync(dir, { recursive: true });
  if (txStatus) {
    const row = { type: "turn_ended", status: txStatus };
    if (txReason) row.error = txReason;
    fs.writeFileSync(path.join(dir, `${chat}.jsonl`), `${JSON.stringify(row)}\n`, "utf8");
  }
  if (bind) {
    g.startGoal(chat, "an objective", { global: true, workspace: WS[0] });
    g.bindGoal(chat);
  }
  const out = h.runOnce({ conversationId: chat, payload: { ...payload, transcript_path: dir, workspace_roots: WS }, judgeCmd: judge });
  return { out, goal: g.readGoal(chat) };
}

check("S1 the owner's Stop pauses the goal", () => {
  const { out, goal } = turn("s1", { payload: { status: "error" }, txStatus: "error", txReason: "user_stopped_generation" });
  assert.equal(out.followup_message, "", "it prompted after a stop");
  assert.equal(goal.status, "paused", `expected paused, got ${goal.status}`);
  assert.ok(goal.stoppedByUserAt, "the stop was not recorded as the owner's");
});

check("S2 an interrupted turn skips and stays active", () => {
  const { out, goal } = turn("s2", { payload: { status: "aborted" }, txStatus: "aborted" });
  assert.equal(out.followup_message, "", "it prompted on an interrupted turn");
  assert.equal(goal.status, "active", `an interruption paused the goal: ${goal.status}`);
  assert.equal(goal.stoppedByUserAt, null, "an interruption was recorded as an owner stop");
  assert.match(String(goal.skipReason), /turn aborted|interrupt/i, `no reason recorded: ${goal.skipReason}`);
});

check("S3 a bare aborted status with no transcript does not pause", () => {
  const { goal } = turn("s3", { payload: { status: "aborted" } });
  assert.equal(goal.status, "active", "a bare abort paused the goal");
});

check("S4 a genuine error is not a stop: the goal stays active", () => {
  const { goal } = turn("s4", { payload: { status: "error" }, txStatus: "error", txReason: "upstream exploded" });
  assert.equal(goal.status, "active", "a plain error paused the goal");
  assert.equal(goal.stoppedByUserAt, null, "a plain error was recorded as an owner stop");
});

check("S5 a clean turn is judged and followed up", () => {
  const { out, goal } = turn("s5", { payload: { status: "success", generation_id: "g5" }, txStatus: "success" });
  assert.match(out.followup_message, /Continue working/, "a clean turn lost its follow-up");
  assert.equal(goal.turnsEvaluated, 1, "the clean turn was not judged");
});

check("S6 a paused goal records why it stayed quiet, and stays quiet", () => {
  const { goal } = turn("s6", { payload: { status: "error" }, txStatus: "error", txReason: "User aborted request" });
  assert.equal(goal.status, "paused");
  // Choice A: a stop pauses until the owner resumes. A later clean turn must NOT
  // lift it - but it must say why it stayed quiet rather than return in silence.
  const again = h.runOnce({ conversationId: "s6", payload: { status: "success", generation_id: "g6", workspace_roots: WS }, judgeCmd: judge });
  assert.equal(again.followup_message, "", "a paused goal spoke");
  assert.equal(g.readGoal("s6").status, "paused", "a later turn lifted a pause the owner did not lift");
  const why = String(g.readGoal("s6").skipReason);
  assert.match(why, /paused/i, `the paused goal recorded no reason: ${why}`);
  assert.match(why, /resume/i, `the reason does not say how to continue: ${why}`);
});

check("S7 a turn ended by the owner's own message sends no goal prompt beside it", () => {
  for (const status of ["aborted", "error"]) {
    const chat = `s7${status}`;
    const { out, goal } = turn(chat, { payload: { status }, txStatus: "error", txReason: "new_message_submitted" });
    assert.equal(out.followup_message, "", `${status}: a goal prompt went out beside the owner's message`);
    assert.equal(goal.status, "active", `${status}: the owner's message paused the goal`);
    const next = turn(chat, { payload: { status: "success", generation_id: `g7${status}` }, txStatus: "success", bind: false });
    assert.match(next.out.followup_message, /Continue working/, `${status}: the goal did not go on afterwards`);
  }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal stop vs interrupt: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
