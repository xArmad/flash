#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * Cross-cutting invariant no single reviewer owns: a goal's state must never
 * contradict its own fields. The reviewers each test their module; this asks the
 * question they cannot - can the file say "completed" while carrying a live stop,
 * a stale skip, an impossible reason, or a verdict from an abandoned direction?
 *
 *   S1  active + a recorded manual stop is impossible (stop pauses, always)
 *   S2  completed + a stop recorded is impossible
 *   S3  active after resuming an impossible goal has no impossible leftovers
 *   S4  revert clears the superseded direction's verdict, keeps its own evidence
 *   S5  amend keeps status, and never revives a completed goal as active
 *   S6  every goal file the store produces passes the invariant check
 *
 * Usage: node bridge/_proof_goal_state_invariants.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-inv-box-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");
process.env.FLASH_GOAL_ROOT = box;
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** Every way a record can contradict itself. Returns a list of complaints. */
function contradictions(goal) {
  const out = [];
  if (!goal) return ["missing record"];
  if (goal.status === "active" && goal.stoppedByUserAt) out.push("active but a manual stop is recorded");
  if (goal.status === "completed" && goal.stoppedByUserAt) out.push("completed but a manual stop is recorded");
  if (goal.status === "active" && goal.status === "active" && goal.completedAt) out.push("active but has a completedAt");
  if (goal.status === "impossible" && !goal.completedAt) out.push("impossible without completedAt");
  if (goal.status === "completed" && !goal.completedAt) out.push("completed without completedAt");
  if (goal.status === "paused" && !goal.pausedAt) out.push("paused without pausedAt");
  if (goal.status === "active" && goal.pausedAt) out.push("active but still carries pausedAt");
  const checks = Array.isArray(goal.checks) ? goal.checks : [];
  if (checks.some((c) => typeof c.met !== "boolean")) out.push("a check has no boolean verdict");
  if (goal.turnsEvaluated !== checks.length && checks.length <= 50) out.push(`turnsEvaluated ${goal.turnsEvaluated} != checks ${checks.length}`);
  if (goal.conversationId && goal.boundConversationId && goal.conversationId !== goal.boundConversationId && goal.status === "active" && !String(goal.conversationId).startsWith("pending")) {
    out.push(`active goal under ${goal.conversationId} bound to ${goal.boundConversationId}`);
  }
  return out;
}

check("S1 a manual stop always pauses - never leaves an active goal with a stop", () => {
  g.startGoal("s1", "an objective", { global: true });
  g.bindGoal("s1");
  g.noteUserStop("s1");
  const goal = g.readGoal("s1");
  assert.equal(goal.status, "paused");
  assert.deepEqual(contradictions(goal), [], contradictions(goal).join("; "));
});

check("S2 a completed goal never carries a manual stop", () => {
  g.startGoal("s2", "an objective", { global: true });
  g.bindGoal("s2");
  g.recordVerdict("s2", { met: true, reason: "done" });
  const goal = g.readGoal("s2");
  assert.equal(goal.status, "completed");
  assert.deepEqual(contradictions(goal), [], contradictions(goal).join("; "));
});

check("S3 resuming an impossible goal leaves no impossible leftovers", () => {
  g.startGoal("s3", "an objective", { global: true });
  g.bindGoal("s3");
  g.recordVerdict("s3", { met: false, impossible: true, reason: "hard blocker" });
  assert.equal(g.readGoal("s3").status, "impossible");
  g.resumeGoal("s3");
  const goal = g.readGoal("s3");
  assert.equal(goal.status, "active");
  assert.equal(goal.completedAt, null, "completedAt survived the resume");
  assert.equal(goal.completedReason, "", "the impossible reason survived");
  assert.deepEqual(contradictions(goal), [], contradictions(goal).join("; "));
});

check("S4 revert removes the abandoned verdict but keeps the restored evidence", () => {
  g.startGoal("s4", "FIRST objective", { global: true });
  g.bindGoal("s4");
  g.recordEvidence("s4", "proof: first 9/9");
  g.recordVerdict("s4", { met: false, reason: "first-direction verdict" });
  g.startGoal("s4", "SECOND objective", { global: true });
  g.recordVerdict("s4", { met: false, reason: "second-direction verdict" });
  g.revertGoal("s4");
  const goal = g.readGoal("s4");
  assert.equal(goal.condition, "FIRST objective");
  assert.match(goal.evidence, /first 9\/9/);
  assert.ok(!/second-direction/.test(goal.lastReason || ""), `a stale verdict survived: ${goal.lastReason}`);
  assert.deepEqual(contradictions(goal), [], contradictions(goal).join("; "));
});

check("S5 amend never revives a finished goal", () => {
  g.startGoal("s5", "an objective", { global: true });
  g.bindGoal("s5");
  g.recordVerdict("s5", { met: true, reason: "done" });
  assert.equal(g.readGoal("s5").status, "completed");
  try { g.amendGoal("s5", "also do more"); } catch { /* a refusal is acceptable */ }
  assert.equal(g.readGoal("s5").status, "completed", "amend revived a completed goal");
});

check("S6 every record the store produced passes the invariant check", () => {
  const dir = process.env.FLASH_GOAL_DIR;
  const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  assert.ok(files.length >= 5, `expected several records, found ${files.length}`);
  for (const f of files) {
    const goal = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const bad = contradictions(goal);
    assert.deepEqual(bad, [], `${f}: ${bad.join("; ")}`);
  }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal state invariants: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
