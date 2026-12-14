#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The live failure this pins: a goal paused reporting
 *
 *   "judge quota: the DeepSeek provider hit its usage limit"
 *
 * 43 seconds after its turn ended - while TWO of five accounts were healthy. The
 * truth was that three dead accounts were tried first, the per-row share ran out
 * before the healthy ones, and one row's 402 was reported as if the whole PROVIDER
 * were exhausted. The owner was told nothing could work while most of it could.
 *
 *   Q1  a failure where NOT every row was tried is NOT a quota pause
 *   Q2  a failure where every row failed on quota IS a quota pause
 *   Q3  goal-ask carries that distinction across the process boundary
 *   Q4  a non-quota failure (no rows at all) is never a quota pause
 *   Q5  the pause message names the rows that were tried
 *
 * Usage: node bridge/_proof_goal_quota_scope.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-qscope-"));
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
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A fake judge command that fails with a chosen message and a chosen verdict line. */
function failingJudge({ message, verdict = null, code = 2 }) {
  const file = path.join(box, `judge-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const lines = [];
  if (verdict) lines.push(`process.stderr.write(${JSON.stringify(`goal-ask verdict: ${JSON.stringify(verdict)}`)} + "\\n");`);
  lines.push(`process.stderr.write(${JSON.stringify(`goal-ask: ${message}`)} + "\\n");`);
  lines.push(`process.exit(${code});`);
  fs.writeFileSync(file, lines.join("\n"), "utf8");
  return [process.execPath, file];
}

const WS = "C:\\proj\\qscope";
const quotaText = "402 Your OpenCode Go limit is used up. Extra balance is on, but your balance is empty";

check("Q4 a non-quota failure is never a quota pause", () => {
  const chat = "q4-nonquota";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  // No structured verdict and a message that is not quota-shaped.
  const judge = failingJudge({ message: "ENOENT: judge script missing" });
  const out = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "work", generation_id: "g1", workspace_roots: [WS] }, judgeCmd: judge });
  assert.equal(String(out?.followup_message || ""), "", "it spoke instead of recording a failure");
  assert.notEqual(g.readGoal(chat).status, "paused", "a missing judge paused the goal as quota");
  assert.notEqual(g.readGoal(chat).pausedReason, "judge-quota", "a missing judge was called quota exhaustion");
});

check("Q1 one row's 402 does NOT pause the goal as provider exhaustion", () => {
  const chat = "q1-partial";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  // The real live shape: a quota-looking message, but only some rows were tried.
  const judge = failingJudge({
    message: quotaText,
    verdict: { ok: false, allQuota: false, rows: 5, outcomes: [{ tail: "hJYj", status: 402, quota: true }] },
  });
  h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "work", generation_id: "g1", workspace_roots: [WS] }, judgeCmd: judge });
  const goal = g.readGoal(chat);
  assert.notEqual(goal.status, "paused", "a partial failure paused the goal");
  assert.notEqual(goal.pausedReason, "judge-quota", "one dead row was reported as provider exhaustion");
  // It must still be VISIBLE, not silently swallowed.
  assert.match(String(goal.lastReason), /judge could not reach a working account/, `the failure was not recorded plainly: ${goal.lastReason}`);
});

check("Q2 every row failing on quota IS a quota pause", () => {
  const chat = "q2-all";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  const judge = failingJudge({
    message: quotaText,
    verdict: {
      ok: false,
      allQuota: true,
      rows: 5,
      outcomes: [
        { tail: "hJYj", status: 402, quota: true },
        { tail: "KOzG", status: 429, quota: true },
        { tail: "iIlY", status: 429, quota: true },
        { tail: "Ay6O", status: 429, quota: true },
        { tail: "lVFs", status: 402, quota: true },
      ],
    },
  });
  h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "work", generation_id: "g1", workspace_roots: [WS] }, judgeCmd: judge });
  const goal = g.readGoal(chat);
  assert.equal(goal.status, "paused", `every row out of quota did not pause: ${goal.status}`);
  assert.equal(goal.pausedReason, "judge-quota", `not recorded as quota: ${goal.pausedReason}`);
  assert.match(String(goal.lastReason), /not caused by the agent/i, "the agent was not cleared of blame");
});

check("Q5 the recorded failure names the rows that were tried", () => {
  const chat = "q5-detail";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  const judge = failingJudge({
    message: quotaText,
    verdict: { ok: false, allQuota: false, rows: 5, outcomes: [{ tail: "hJYj", status: 402, quota: true }, { tail: "KOzG", status: 429, quota: true }] },
  });
  h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "work", generation_id: "g1", workspace_roots: [WS] }, judgeCmd: judge });
  const reason = String(g.readGoal(chat).lastReason || "");
  assert.match(reason, /hJYj=402/, `the tried rows are not named: ${reason}`);
  assert.match(reason, /KOzG=429/, `the tried rows are not named: ${reason}`);
  assert.match(reason, /of 5 accounts/, `the account total is not named: ${reason}`);
});

await checkAsync("Q3 goal-ask carries the distinction across the process boundary", async () => {
  // The engine reports "every account cooling" as all_routes_cooling; one
  // account's refusal is not that. Both shapes must cross the boundary intact.
  const { fakeEngine, refused, runNode } = await import("./_fake_engine.mjs");
  const e = await fakeEngine(({ res, n }) => (n === 1
    ? refused(res, "OpenAI Chat 404: model definitely-not-a-model-xyz not found")
    : refused(res, "no configured route can serve this request: every account cooling", { allCooling: true })));
  const once = () => runNode(["--no-warnings", path.join(HERE, "goal-ask.mjs"), "--deepseek", "--model", "definitely-not-a-model-xyz"], {
    input: "say ok",
    env: e.env,
  });
  const facts = (r) => {
    assert.equal(r.status, 2, `the judge did not fail as expected (status ${r.status}): ${String(r.stderr).slice(0, 200)}`);
    const line = String(r.stderr || "").match(/goal-ask verdict: (\{[^\n]*\})/);
    assert.ok(line, `no structured verdict crossed the boundary: ${String(r.stderr).slice(0, 200)}`);
    return JSON.parse(line[1]);
  };
  try {
    const missing = facts(await once());
    assert.equal(missing.allQuota, false, "a model that never existed was reported as quota exhaustion");
    assert.equal(typeof missing.rows, "number", "the row count did not cross the boundary");
    const cooling = facts(await once());
    assert.equal(cooling.allQuota, true, "every account cooling did not read as the provider being out");
  } finally {
    await e.close();
  }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal quota scope: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
