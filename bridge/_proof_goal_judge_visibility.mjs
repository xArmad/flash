#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The bug this pins, found from the owner's own event log: the judge stopped
 * working for hours and nothing said so.
 *
 *   03:37:05  judge-error  "judge exited 2: ... 402 Your OpenCode Go limit is used up"
 *   03:37:05  answered=False chars=0        <- no prompt, so no next turn
 *   goal record: status "active", consecutiveFailures 0, no failure marker
 *
 * Two faults:
 *  1. `judgeQuotaFailure` did not recognise a bare `402 ... limit is used up`
 *     (the live DeepSeek/OpenCode shape), so the provider was never named and the
 *     goal was never paused - it looked healthy while every turn went unjudged.
 *  2. An unrecognised judge failure was written to the event log only. The goal
 *     record kept saying "active", so `status` could not tell the owner.
 *
 *   K1  the real 402 "Go limit is used up" text is recognised, naming DeepSeek
 *   K2  a quota failure PAUSES the goal and names the provider and the reason
 *   K3  an unrecognised failure marks the goal `judgeUnavailable`, visible in status
 *   K4  a later successful verdict CLEARS the marker
 *   K5  driving the REAL hook entry with a failing judge leaves a visible reason
 *
 * Usage: node bridge/_proof_goal_judge_visibility.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-vis-"));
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

/** The exact provider text recorded live, wrapped as the hook wraps it. */
const LIVE_402 = `judge exited 2: (node:2304) ExperimentalWarning: SQLite is an experimental feature and might change at any time
goal-ask: no OpenCode row answered (DeepSeek V4.1 Flash 1017: 402 Your OpenCode Go limit is used up. Extra usage is on, but your balance is too low)`;

const WS = "C:\\proj\\vis";

check("K1 the real 402 'Go limit is used up' text is recognised, naming DeepSeek", () => {
  const q = h.judgeQuotaFailure(LIVE_402);
  assert.ok(q, "the live provider text was not recognised as a quota failure");
  assert.equal(q.provider, "DeepSeek", `wrong provider: ${q.provider}`);
  assert.equal(q.status, "402", `wrong status: ${q.status}`);
});

check("K2 a quota failure pauses the goal and states the reason", () => {
  const chat = "vis-quota";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  const q = h.judgeQuotaFailure(LIVE_402);
  const after = g.recordQuotaFailure(chat, { ...q, reason: LIVE_402 });
  assert.equal(after.status, "paused", `a quota failure did not pause the goal: ${after.status}`);
  assert.match(String(after.lastReason), /DeepSeek/, "the reason does not name the provider");
  assert.match(String(after.lastReason), /not caused by the agent/i, "the agent is not cleared of blame");
  const said = g.goalSummary(chat).says;
  assert.match(said, /paused/, "status does not report the pause");
});

check("K3 an unrecognised failure marks the goal judgeUnavailable, visible in status", () => {
  const chat = "vis-unknown";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  g.recordFailure(chat, "judge timed out after 120 s");
  const goal = g.readGoal(chat);
  assert.ok(goal.judgeUnavailable, "the failure was not recorded on the goal");
  assert.match(String(goal.judgeUnavailable.reason), /timed out/, "the stored reason is wrong");
  const said = g.goalSummary(chat).says;
  assert.match(said, /judge unavailable/i, `status does not report the dead judge: ${said}`);
});

check("K4 a later successful verdict clears the marker", () => {
  const chat = "vis-unknown";
  g.recordVerdict(chat, { met: false, phase: "working", reason: "not yet" });
  assert.equal(g.readGoal(chat).judgeUnavailable, null, "the stale marker survived a successful verdict");
  assert.doesNotMatch(String(g.goalSummary(chat).says), /judge unavailable/i, "status still reports a dead judge");
});

await checkAsync("K5 the REAL hook entry leaves a visible reason when the judge fails", async () => {
  const chat = "vis-hook";
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
  const judge = path.join(box, "bad-judge.mjs");
  // Exit 2 with the provider's own words, exactly like the live failure.
  fs.writeFileSync(judge, `process.stderr.write(${JSON.stringify(LIVE_402)});process.exit(2)`, "utf8");
  const tx = path.join(box, "tx");
  fs.mkdirSync(tx, { recursive: true });
  fs.writeFileSync(path.join(tx, `${chat}.jsonl`), `${JSON.stringify({ type: "turn_ended", status: "completed" })}\n`, "utf8");

  await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], {
      env: { ...process.env, FLASH_GOAL_JUDGE: `"${process.execPath}" "${judge}"` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(JSON.stringify({
      conversation_id: chat, generation_id: "vis-1", model: "m", model_id: "m1", model_params: {},
      status: "completed", loop_count: 0, session_id: "s", hook_event_name: "stop", cursor_version: "v",
      workspace_roots: [WS], user_email: "e@x", transcript_path: path.join(tx, `${chat}.jsonl`),
    }));
    child.on("exit", resolve);
  });

  const goal = g.readGoal(chat);
  assert.equal(goal.status, "paused", `a quota failure through the real hook did not pause: ${goal.status}`);
  assert.match(String(goal.lastReason), /DeepSeek/, "the goal does not name the provider");
  const said = g.goalSummary(chat).says;
  assert.match(said, /paused/i, `status hides the failure: ${said}`);
});

setTimeout(() => {
  fs.rmSync(box, { recursive: true, force: true });
  console.log(`goal judge visibility: ${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
}, 100);
