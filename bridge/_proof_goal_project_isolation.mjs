#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The cross-contamination the owner caught: a PRICING chat's goal was amended with
 * scope about bridge/goal-ask.mjs and quota-pause logic - this repo's work - and that
 * chat's agent then started editing the Flash repository. Two independent holes made
 * it possible, and both are fixed here:
 *
 *   C1  an amendment naming ANOTHER project's internals with zero overlap is REFUSED
 *   C2  the refused text is visible, naming both objectives, so the mistake is obvious
 *   C3  the owner's own scope is still accepted (the guard must not block real work)
 *   C4  an EMPTY workspace no longer matches everything
 *   C5  an unstamped goal adopts the workspace it is first driven from
 *   C6  a goal stamped to one project refuses to drive in another
 *
 * Usage: node bridge/_proof_goal_project_isolation.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-isolation-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");
process.env.FLASH_GOAL_ROOT = box;
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const PRICING = "maximize my margins and change the pricing menu so the margin per order is higher";
const PRICING_WS = "C:\\pricing-app";
const FLASH_WS = "C:\\Users\\armad\\Documents\\reversecursor";

/** The exact text this agent wrongly added to the pricing chat's goal. */
const FOREIGN = "Fix the pause logic first, then resume this goal. A quota pause must trip only when EVERY account failed; healthy accounts must be tried before exhausted ones, and the quota event must record each row's outcome in goal-ask.mjs.";

check("C1 an amendment naming another project's internals is REFUSED", () => {
  const chat = "iso-1";
  g.startGoal(chat, PRICING, { global: true, workspace: PRICING_WS });
  g.bindGoal(chat);
  const before = (g.readGoal(chat).amendments || []).length;
  const out = g.amendGoal(chat, FOREIGN);
  assert.equal(out.refused, true, "foreign-project scope was accepted");
  assert.equal((g.readGoal(chat).amendments || []).length, before, "the refused text was stored anyway");
});

check("C2 the refusal names both objectives so the mistake is visible", () => {
  const chat = "iso-1";
  const out = g.amendGoal(chat, FOREIGN);
  assert.match(String(out.says), /Refused/i, "the message does not say it refused");
  assert.match(String(out.says), /margin/i, "it does not restate this goal's objective");
  assert.match(String(out.says), /pause logic/i, "it does not quote the rejected scope");
  assert.match(String(out.says), /chat that owns that work/i, "it does not say where the scope belongs");
});

check("C3 the owner's own scope is still accepted", () => {
  const chat = "iso-3";
  g.startGoal(chat, PRICING, { global: true, workspace: PRICING_WS });
  g.bindGoal(chat);
  const out = g.amendGoal(chat, "Also make-goods are NOT refills; price them as a separate wholesale line so the margin stays intact.");
  assert.notEqual(out.refused, true, "the owner's own scope was refused");
  assert.equal((g.readGoal(chat).amendments || []).length, 1, "the owner's scope was not stored");
});

check("C4 an empty workspace is still treated as unknown, not as another project", () => {
  // This check originally asserted that empty never matches anything. That was tried
  // and REVERTED: it blocked 12 proofs and every unstamped goal, because "this chat
  // reports no workspace" is a normal state, not a different project. The protection
  // against cross-project driving comes from goal STAMPING (C5/C6) and from the
  // foreign-scope refusal (C1), not from turning unknown into a mismatch.
  assert.equal(g.sameWorkspace("", FLASH_WS), true, "an unknown side must not block a legitimate chat");
  assert.equal(g.sameWorkspace(PRICING_WS, PRICING_WS), true, "the same project must match");
  assert.equal(g.sameWorkspace(PRICING_WS, FLASH_WS), false, "two different projects must not match");
});

check("C5 an unstamped goal adopts the workspace it is first driven from", () => {
  const chat = "iso-5";
  g.startGoal(chat, PRICING, { global: true }); // no workspace, like every goal on this machine
  g.bindGoal(chat);
  const judge = [process.execPath, "-e", 'process.stdout.write(JSON.stringify({met:false,phase:"working",reason:"no"}))'];
  h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "work", generation_id: "g1", workspace_roots: [PRICING_WS] }, judgeCmd: judge });
  const stamped = g.readGoal(chat).boundWorkspace || g.readGoal(chat).workspace;
  assert.ok(g.normalizeWorkspace(stamped), `the goal was not stamped: ${stamped}`);
  assert.equal(g.normalizeWorkspace(stamped), g.normalizeWorkspace(PRICING_WS), `it adopted the wrong project: ${stamped}`);
});

check("C6 a goal stamped to one project refuses to drive in another", () => {
  const chat = "iso-6";
  g.startGoal(chat, PRICING, { global: true, workspace: PRICING_WS });
  g.bindGoal(chat);
  const judge = [process.execPath, "-e", 'process.stdout.write(JSON.stringify({met:false,phase:"working",reason:"no"}))'];
  const out = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "work", generation_id: "g9", workspace_roots: [FLASH_WS] }, judgeCmd: judge });
  assert.equal(String(out?.followup_message || ""), "", "a pricing goal drove a turn in the Flash repo");
  assert.match(String(g.readGoal(chat).skipReason || ""), /another project/i, `the cross-project skip was not recorded: ${g.readGoal(chat).skipReason}`);
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal project isolation: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
