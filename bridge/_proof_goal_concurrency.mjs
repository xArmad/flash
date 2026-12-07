#!/usr/bin/env node
/**
 * @proof-kind switch
 *
 * The three things the live judge said were missing, each tested against the
 * running processes, not a simulation:
 *
 *   Y1  a lock: N processes writing the same goal AT ONCE never lose an update
 *       (each appends one distinct check; the final file has all of them)
 *   Y2  a stale lock (a crashed process) is broken, never a hang
 *   Y3  token accounting: judge usage from the stream lands in the goal and
 *       shows in status
 *   Y4  the stall limit is three identical checks (the objective's number)
 *
 * Usage: node bridge/_proof_goal_concurrency.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-conc-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

// A child worker: waits for a start time, then appends one check with a unique reason.
const worker = path.join(box, "worker.mjs");
fs.writeFileSync(worker, `
import fs from "node:fs";
const dir = process.env.FLASH_GOAL_DIR;
const g = await import("file:///${HERE.replace(/\\/g, "/")}/goal.mjs");
const at = Number(process.argv[2]);
const id = process.argv[3];
const wait = Math.max(0, at - Date.now());
await new Promise((r) => setTimeout(r, wait));
g.recordVerdict("race", { met: false, reason: "worker-" + id });
process.exit(0);
`, "utf8");

await check("Y1 eight simultaneous writers lose no update", async () => {
  g.startGoal("race", "concurrent");
  const at = Date.now() + 700;
  const kids = Array.from({ length: 8 }, (_, i) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [worker, String(at), String(i)], { env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR }, stdio: "ignore", windowsHide: true });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${i} exited ${code}`))));
    p.on("error", reject);
  }));
  await Promise.all(kids);
  const goal = g.readGoal("race");
  assert.equal(goal.turnsEvaluated, 8, `turnsEvaluated=${goal.turnsEvaluated}`);
  assert.equal(goal.checks.length, 8, `checks=${goal.checks.length}`);
  const reasons = new Set(goal.checks.map((c) => c.reason));
  for (let i = 0; i < 8; i += 1) assert.ok(reasons.has(`worker-${i}`), `missing worker-${i}`);
  // And the per-check history folder has every one of them.
  const dir = path.join(g.checkDir(), "race");
  assert.equal(fs.readdirSync(dir).length, 8, `history=${fs.readdirSync(dir).length}`);
});

await check("Y2 a stale lock is broken, not awaited forever", async () => {
  g.startGoal("stale", "cond");
  const lock = `${g.goalFile("stale")}.lock`;
  fs.writeFileSync(lock, "99999999", "utf8");
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(lock, old, old);
  const t0 = Date.now();
  g.recordVerdict("stale", { met: true, reason: "broke a stale lock" });
  const took = Date.now() - t0;
  assert.equal(g.readGoal("stale").status, "completed");
  assert.ok(took < 4000, `took ${took}ms`);
  assert.equal(fs.existsSync(lock), false, "the stale lock was left behind");
});

await check("Y3 judge usage lands in the goal and status", async () => {
  g.startGoal("tok", "cond");
  const h = await import("./goal-hook.mjs");
  // A judge that prints a verdict and the usage line goal-ask prints.
  const judge = path.join(box, "judge.mjs");
  fs.writeFileSync(judge, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{process.stdout.write('{"met": true, "reason": "ok"}');process.stderr.write('goal-ask usage: ' + JSON.stringify({tokens: 1234}) + '\\n');});\n`, "utf8");
  h.runOnce({ conversationId: "tok", payload: { transcript: "done" }, judgeCmd: [process.execPath, judge] });
  const after = g.readGoal("tok");
  assert.equal(after.status, "completed");
  assert.equal(after.tokensSpent, 1234, `tokensSpent=${after.tokensSpent}`);
});

await check("Y4 the stall limit is three", async () => {
  assert.equal(g.STALL_LIMIT, 3);
  g.startGoal("stall3", "cond");
  g.recordEvidence("stall3", "same");
  assert.equal(g.recordVerdict("stall3", { met: false, reason: "x" }).status, "active");
  assert.equal(g.recordVerdict("stall3", { met: false, reason: "x" }).status, "active");
  assert.equal(g.recordVerdict("stall3", { met: false, reason: "x" }).status, "paused");
});

console.log(`goal concurrency: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
