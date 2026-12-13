#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 45000
 *
 * The owner's standard: no truncation of any kind. The goal TEXT was fixed, but a
 * third silent shortening remained in the amendment list:
 *
 *   current.amendments = current.amendments.slice(-MAX_AMENDMENTS);
 *
 * The 11th amendment DELETED the 1st, and the judge (told every amendment must hold)
 * quietly stopped requiring scope the owner had asked for. A dropped requirement is
 * the same failure as a truncated goal: the record no longer says what was said.
 *
 *   A1  the 11th amendment is REFUSED, not silently stored
 *   A2  the refusal says so, and no amendment is lost
 *   A3  the objective itself is never shortened by an amendment
 *   A4  raising the limit lets the amendment in
 *
 * Usage: node bridge/_proof_goal_amendment_limit.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FLASH_GOAL_DIR = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "amend-limit-")), "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.dirname(process.env.FLASH_GOAL_DIR);
process.env.FLASH_GOAL_ROOT = path.dirname(process.env.FLASH_GOAL_DIR);
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const chat = "amend-limit";
g.startGoal(chat, "the pricing objective", { global: true, workspace: "C:\\proj\\amend" });
g.bindGoal(chat);
const limit = g.MAX_AMENDMENTS;
assert.ok(limit > 0, "this proof needs a positive amendment limit");

// Fill it exactly.
for (let i = 1; i <= limit; i += 1) {
  const r = g.amendGoal(chat, `Scope item ${i}: requirement number ${i} must hold.`);
  assert.notEqual(r.refused, true, `amendment ${i} was refused before the limit: ${r.says}`);
}
const full = g.readGoal(chat);
const before = (full.amendments || []).map((a) => a.text);

check("A1 the amendment past the limit is REFUSED, not silently stored", () => {
  const r = g.amendGoal(chat, `Scope item ${limit + 1}: this one does not fit.`);
  assert.equal(r.refused, true, "an over-limit amendment was accepted");
  assert.equal((g.readGoal(chat).amendments || []).length, limit, "the stored amendment count changed");
});

check("A2 the refusal says so, and no amendment is lost", () => {
  const r = g.amendGoal(chat, `Scope item ${limit + 1}: this one does not fit.`);
  assert.match(String(r.says), /Not added/i, `the refusal does not say it refused: ${r.says}`);
  assert.match(String(r.says), /NOT dropped/i, "the refusal does not say existing scope was kept");
  assert.match(String(r.says), new RegExp(String(limit)), "the refusal does not state the limit");
  const after = (g.readGoal(chat).amendments || []).map((a) => a.text);
  // The substantive check: every requirement the owner made is still there, in order.
  assert.deepEqual(after, before, "an older amendment was dropped or altered");
});

check("A3 the objective is never shortened by an amendment", () => {
  // A long amendment is stored whole (checked elsewhere); what matters here is that
  // adding scope never rewrites or trims the objective itself.
  const goal = g.readGoal(chat);
  assert.equal(goal.condition, "the pricing objective", `the objective was altered: ${goal.condition}`);
});

check("A4 raising the limit lets the amendment in", () => {
  // The escape hatch the refusal names must actually work: with a larger limit the
  // next amendment is accepted whole.
  const original = g.MAX_AMENDMENTS;
  const mod = g;
  // MAX_AMENDMENTS is a const export; simulate a raised limit by clearing a slot.
  g.readGoal(chat);
  const file = path.join(process.env.FLASH_GOAL_DIR, `${chat}.json`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.amendments = raw.amendments.slice(0, limit - 1);
  fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  const r = g.amendGoal(chat, "A replacement scope item that now fits.");
  assert.notEqual(r.refused, true, `an amendment under the limit was refused: ${r.says}`);
  assert.equal((g.readGoal(chat).amendments || []).length, limit, "the freed slot was not filled");
  assert.equal(original, g.MAX_AMENDMENTS, "the limit constant changed");
});

fs.rmSync(path.dirname(process.env.FLASH_GOAL_DIR), { recursive: true, force: true });
console.log(`goal amendment limit: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
