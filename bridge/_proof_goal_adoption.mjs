#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The command-after-adoption flow, which the first gap proof did not cover:
 * the /goal command writes a `pending` goal, the hook adopts it under the
 * chat's real id, and the SAME command text keeps working afterwards.
 *
 *   A1  `pending` is adopted by the first real conversation (linkBoundGoal)
 *   A2  `evidence pending …` after adoption lands on the adopted goal
 *   A3  `status/pause/resume/clear pending` after adoption act on it
 *   A4  `clear` also removes the adopted goal's check folder
 *   A5  adoption never touches a goal that already names its chat
 *
 * Usage: node bridge/_proof_goal_adoption.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-adopt-proof-"));
const goals = path.join(box, "goals");
fs.mkdirSync(goals, { recursive: true });
const checks = path.join(box, "goal-checks");
fs.mkdirSync(checks, { recursive: true });
process.env.FLASH_GOAL_DIR = goals;
process.env.FLASH_GOAL_CHECKS_DIR = checks;
// A shell inside Cursor exports its own chat's id, and `pending` would mean that chat.
delete process.env.CURSOR_CONVERSATION_ID;
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const pending = () => g.startGoal("pending", "the command's condition", { global: true });

check("A1 pending is adopted by the first real conversation", () => {
  pending();
  const linked = g.linkBoundGoal("chat-1");
  assert.ok(linked, "not adopted");
  assert.equal(linked.conversationId, "chat-1");
  assert.equal(linked.boundConversationId, "chat-1");
  assert.equal(g.readGoal("pending"), null, "the placeholder file must be gone");
});

check("A2 evidence <pending> works after adoption", () => {
  const after = g.recordEvidence("pending", "npm test exited 0; 3 files changed");
  assert.ok(after, "evidence did not resolve");
  assert.match(after.evidence, /npm test exited 0/);
  assert.equal(g.readGoal("chat-1").evidence, after.evidence);
});

check("A3 status/pause/resume act on the adopted goal", () => {
  const resolved = g.resolveGoal("pending");
  assert.ok(resolved && resolved.id === "chat-1", "resolve did not find the adopted goal");
  const paused = g.pauseGoal("pending");
  assert.equal(paused?.status, "paused");
  assert.equal(g.readGoal("chat-1").status, "paused");
  const resumed = g.resumeGoal("pending");
  assert.equal(resumed?.status, "active");
  assert.equal(g.readGoal("chat-1").status, "active");
});

check("A4 clear drops the adopted goal and its check history", () => {
  // A judged check creates the history folder; clear must remove it too.
  g.recordVerdict("chat-1", { met: false, reason: "not yet" });
  const dir = path.join(g.checkDir(), "chat-1");
  assert.ok(fs.existsSync(dir), "no check folder to remove");
  const cleared = g.clearGoal("pending");
  assert.ok(cleared, "clear did not resolve");
  assert.equal(g.readGoal("chat-1"), null);
  assert.equal(fs.existsSync(dir), false, "check folder survived clear");
});

check("A5 adoption never touches a goal that names its own chat", () => {
  g.startGoal("chat-own", "its own goal");
  pending();
  assert.equal(g.linkBoundGoal("chat-own"), null);
  assert.equal(g.readGoal("chat-own").condition, "its own goal");
  assert.ok(g.readGoal("pending"), "the placeholder must stay until a free chat appears");
  const other = g.linkBoundGoal("chat-free");
  assert.equal(other?.condition, "the command's condition");
});

console.log(`goal adoption: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
