#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The gaps found by the in-depth review, each with a test that fails if the gap
 * returns. No model, no network, no Cursor.
 *
 *   X1  one read/write in recordVerdict: a completed goal stays completed and
 *       keeps its check (the old code re-read and erased it)
 *   X2  checks are kept in a folder, one file per check, beyond the goal file's
 *       last 50
 *   X3  the stall guard pauses after STALL_LIMIT identical "not met" checks and
 *       a changing evidence never pauses
 *   X4  a goal bound to one conversation is not driven by another (mayDrive)
 *   X5  linkBoundGoal adopts a placeholder goal for the first real chat, and
 *       never steals a goal that chat already has
 *   X6  the events log rotates rather than growing without limit
 *   X7  the native availability check fails closed: no token -> goal=false with
 *       a reason, never a false "yes"
 *
 * Usage: node bridge/_proof_goal_gaps.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-gaps-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");
const { nativeGoalAvailability } = await import("./goal-native.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("X1 a completed goal keeps its status and its check", () => {
  g.startGoal("x1", "done");
  g.recordVerdict("x1", { met: true, reason: "proof ran green" });
  const after = g.readGoal("x1");
  assert.equal(after.status, "completed");
  assert.equal(after.checks.length, 1);
  assert.equal(after.checks[0].met, true);
});

check("X2 the check folder keeps one file per check", () => {
  // A UNIQUE goal per run. Earlier versions reused a fixed name, so the folder already
  // held files from a previous execution (or from X1's completed goal) and this saw 2,
  // 3, 4 files - a false failure about accumulation, not about the behaviour under test
  // (one file per check). A fresh id makes the assertion independent of any prior run.
  const id = `x2-folder-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  g.startGoal(id, "cond");
  const dir = path.join(g.checkDir(), path.basename(g.goalFile(id)).replace(/\.json$/, ""));
  g.recordVerdict(id, { met: false, reason: "a" });
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1, files.join(","));
  // A verdict for a goal that does not exist writes no record at all.
  g.recordVerdict("x2", { met: false, reason: "a" });
  assert.equal(g.readGoal("x2"), null, "no goal, no record");
});

check("X3 the stall guard pauses on no progress and never on progress", () => {
  g.startGoal("x3", "cond");
  for (let i = 1; i <= g.STALL_LIMIT; i += 1) {
    g.recordEvidence("x3", "same");
    const after = g.recordVerdict("x3", { met: false, reason: "same" });
    if (i < g.STALL_LIMIT) assert.equal(after.status, "active", `paused too early at ${i}`);
    else assert.equal(after.status, "paused", "did not pause at the limit");
  }
  assert.match(g.readGoal("x3").lastReason, /no progress/);
  g.resumeGoal("x3");
  assert.equal(g.readGoal("x3").status, "active");
  g.startGoal("x3b", "cond");
  for (let i = 1; i <= g.STALL_LIMIT + 3; i += 1) {
    g.recordEvidence("x3b", `progress ${i}`);
    const after = g.recordVerdict("x3b", { met: false, reason: "not yet" });
    assert.equal(after.status, "active", `a progressing goal paused at ${i}`);
  }
});

check("X4 a goal bound to one conversation is not driven by another", () => {
  g.startGoal("conv-a", "one chat only");
  g.bindGoal("conv-a");
  assert.equal(g.mayDrive(g.readGoal("conv-a"), "conv-a"), true);
  assert.equal(g.mayDrive(g.readGoal("conv-a"), "conv-b"), false);
});

check("X5 linkBoundGoal adopts a placeholder and never steals an existing goal", () => {
  g.startGoal("pending", "from the command", { global: true });
  const linked = g.linkBoundGoal("real-chat");
  assert.ok(linked, "placeholder was not adopted");
  assert.equal(linked.conversationId, "real-chat");
  assert.equal(linked.boundConversationId, "real-chat");
  assert.equal(g.readGoal("real-chat").condition, "from the command");
  // A chat with its own goal keeps it.
  g.startGoal("other-chat", "its own goal");
  g.startGoal("pending", "a later placeholder", { global: true });
  assert.equal(g.linkBoundGoal("other-chat"), null);
  assert.equal(g.readGoal("other-chat").condition, "its own goal");
});

check("X6 the events log rotates", () => {
  const file = path.join(process.env.FLASH_GOAL_DIR, "events.jsonl");
  // Push it past the rotation threshold with one big record.
  fs.appendFileSync(file, `${"x".repeat(1024 * 1024 + 10)}\n`, "utf8");
  g.startGoal("rotate", "cond");
  assert.ok(fs.existsSync(`${file}.1`), "no rotated file");
  assert.ok(fs.statSync(file).size < 1024 * 1024, "the live log was not reset");
});

await (async () => {
  try {
    const noToken = await nativeGoalAvailability({ token: "" });
    // With no token the check must not claim native availability.
    if (noToken.token === false) {
      assert.equal(noToken.goal, false);
      assert.match(String(noToken.why), /token|sign in/i);
    }
    const unreachable = await nativeGoalAvailability({ token: "x".repeat(40), fetchImpl: async () => { throw new Error("offline"); } });
    assert.equal(unreachable.goal, false);
    assert.equal(unreachable.reachable, false);
    pass += 1;
    console.log("PASS X7 native check fails closed");
  } catch (e) {
    fail += 1;
    console.log(`FAIL X7 native check fails closed: ${e.message}`);
  }
})();

console.log(`goal gaps: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
