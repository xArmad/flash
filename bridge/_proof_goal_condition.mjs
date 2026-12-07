#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The collision the owner hit: "/goal /judge" made the goal's completion
 * condition be "/judge" - a command name, which no turn could ever satisfy.
 *
 *   G1  a bare command is refused, with the command's name in the message
 *   G2  nothing is written to disk when it is refused
 *   G3  a real condition that merely starts with a slash still starts
 *   G4  an ordinary condition is unaffected
 *
 * Usage: node bridge/_proof_goal_condition.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-cond-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const cli = path.join(HERE, "goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const run = (condition) => spawnSync(process.execPath, [cli, "set-any", "pending", condition], {
  encoding: "utf8",
  timeout: 60000,
  env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR },
});
const goalFiles = () => {
  try { return fs.readdirSync(process.env.FLASH_GOAL_DIR).filter((n) => n.endsWith(".json")); } catch { return []; }
};
const clear = () => {
  for (const f of goalFiles()) fs.rmSync(path.join(process.env.FLASH_GOAL_DIR, f), { force: true });
};

check("G1 a bare command is refused and named", () => {
  clear();
  const res = run("/judge");
  assert.equal(res.status, 64, `exit ${res.status}`);
  assert.match(res.stdout, /is a command, not a completion condition/);
  assert.match(res.stdout, /Run \/judge on its own line/, "it does not say what to do");
});

check("G2 nothing is written when it is refused", () => {
  clear();
  run("/judge");
  assert.deepEqual(goalFiles(), [], `a goal was created: ${goalFiles().join(",")}`);
});

check("G3 a condition that starts with a command but has real words still starts", () => {
  clear();
  const res = run("/judge should run, and the suite passes");
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /Goal active:/);
  assert.equal(goalFiles().length, 1, "no goal file");
});

check("G4 an ordinary condition is unaffected", () => {
  clear();
  const res = run("the build exits 0 and 92/92 proofs pass");
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /Goal active: the build exits 0/);
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal condition: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
