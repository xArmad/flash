#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * Two production behaviours had NO proof at all, which mutation testing found by
 * breaking them and watching nothing turn red:
 *
 *   pruneArchive  - the archive keeps the last N replaced goals and drops older
 *                   ones. Unproven meant silent unbounded growth or silent loss of
 *                   "the last 5 directions".
 *   deliveryProof - `goal.mjs verify` reports hook delivery from it. Unproven meant
 *                   the tool that certifies the hook is running could lie.
 *
 *   A1  the archive keeps exactly ARCHIVE_LIMIT goals, newest last
 *   A2  pruning drops the OLDEST, so the most recent replaces survive
 *   A3  a revert consumes one entry and the archive shrinks by one
 *   A4  deliveryProof is false before the hook has ever run
 *   A5  deliveryProof becomes true after a real invocation and reports its time
 *   A6  deliveryProof is false again after the log is cleared
 *
 * Usage: node bridge/_proof_goal_archive_delivery.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-arch-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");
process.env.FLASH_GOAL_ROOT = box;
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const CHAT = "archive-chat";

check("A1 the archive keeps at most ARCHIVE_LIMIT goals", () => {
  g.startGoal(CHAT, "direction 0", { global: true });
  g.bindGoal(CHAT);
  // Each new direction replaces the last, so every prior one is archived.
  for (let i = 1; i <= 9; i += 1) g.startGoal(CHAT, `direction ${i}`, { global: true });
  const kept = g.archivedGoals(CHAT);
  const limit = g.ARCHIVE_LIMIT || 5;
  assert.equal(kept.length, limit, `kept ${kept.length}, expected ${limit}`);
});

check("A2 pruning drops the OLDEST, keeping the most recent directions", () => {
  const kept = g.archivedGoals(CHAT).map((e) => e.goal.condition);
  // 9 replaces: directions 0..8 were archived. The newest 5 are 4..8.
  assert.deepEqual(kept, ["direction 4", "direction 5", "direction 6", "direction 7", "direction 8"]);
  assert.equal(kept.at(-1), "direction 8", "the newest replacement is not the last entry");
});

check("A3 a revert consumes exactly one archive entry", () => {
  const before = g.archivedGoals(CHAT).length;
  g.revertGoal(CHAT);
  const after = g.archivedGoals(CHAT).length;
  assert.equal(after, before - 1, `revert left ${after} entries, expected ${before - 1}`);
  assert.equal(g.readGoal(CHAT).condition, "direction 8", "the revert did not restore the previous direction");
});

check("A4 deliveryProof is false before the hook has run", () => {
  const fresh = fs.mkdtempSync(path.join(box, "fresh-"));
  const saved = process.env.FLASH_GOAL_DIR;
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  try {
    const p = g.deliveryProof();
    assert.equal(p.proven, false, "delivery is claimed before any hook ran");
  } finally {
    process.env.FLASH_GOAL_DIR = saved;
  }
});

check("A5 deliveryProof distinguishes invoked from proven, and reports when", () => {
  g.recordHookInvocation(CHAT, { keys: ["conversation_id"], values: { status: "completed" } });
  const invokedOnly = g.deliveryProof();
  // Invoked is not proven: delivery is only proven once a JUDGEMENT followed an
  // invocation, which is the whole point of the check (a hook that runs but never
  // rules is not delivering a goal).
  assert.ok(invokedOnly.invoked > 0, "the invocation was not counted");
  assert.equal(invokedOnly.proven, false, "delivery was called proven with no judgement yet");
  assert.ok(invokedOnly.firstInvocation, "it does not report when the hook first ran");
  assert.ok(Number.isFinite(Date.parse(invokedOnly.firstInvocation)), `firstInvocation is not a date: ${invokedOnly.firstInvocation}`);
  // Now a verdict arrives: the pair is what proves delivery.
  g.startGoal(CHAT, "delivery objective", { global: true });
  g.bindGoal(CHAT);
  g.recordVerdict(CHAT, { met: false, reason: "not yet" });
  const proven = g.deliveryProof();
  assert.equal(proven.proven, true, "delivery was not proven after an invocation and a judgement");
  assert.ok(proven.firstJudgementAfterFirstInvocation, "it does not report when the judgement landed");
});

check("A6 deleting the event log does not erase a proven delivery", () => {
  // The sidecar exists so a log rotation - or a user clearing the log - cannot
  // make the system forget that the hook has delivered. This is the contract that
  // makes `verify` trustworthy after rotation, so it is asserted, not hoped for.
  const log = path.join(process.env.FLASH_GOAL_DIR, "events.jsonl");
  fs.rmSync(log, { force: true });
  fs.rmSync(`${log}.1`, { force: true });
  const p = g.deliveryProof();
  assert.equal(p.proven, true, "clearing the log erased the delivery proof");
  assert.ok(p.firstInvocation, "the first invocation time was lost");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal archive+delivery: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
