#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The Stop-hook wiring, end to end without Cursor or a model.
 *
 *   E1  `.cursor/hooks.json` is valid against Cursor's own rules: version, a
 *       `stop` array, a command script with a string command, positive timeout,
 *       loop_limit
 *   E2  the hook script the config points at exists and parses
 *   E3  a realistic Cursor payload (conversation id + transcript) reaches the
 *       goal, the judge runs, and the hook prints {"followup_message": "..."}
 *   E4  a conversation with no goal and no global goal prints {} (silent)
 *   E5  a global goal is found from ANY conversation id (the hook fallback)
 *   E6  a finished goal prints {} on the next stop
 *
 * The judge is a local fake; the real judge is goal-ask through Flash.
 *
 * Usage: node bridge/_proof_goal_wiring.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-wiring-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const goal = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

function fakeJudge(json) {
  const file = path.join(box, `judge-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(json)}));\n`, "utf8");
  return `${process.execPath} ${file}`;
}

function runHook(payload, judge) {
  const env = { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR };
  if (judge) env.FLASH_GOAL_JUDGE = judge;
  const res = spawnSync(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  const out = JSON.parse(res.stdout.trim());
  assert.ok(typeof out === "object" && "followup_message" in out, `hook printed ${res.stdout}`);
  return out;
}

check("E1 .cursor/hooks.json follows Cursor's rules", () => {
  const file = path.join(HERE, "..", ".cursor", "hooks.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(typeof cfg.version, "number");
  assert.ok(cfg.version >= 1);
  assert.ok(Array.isArray(cfg.hooks.stop));
  for (const script of cfg.hooks.stop) {
    assert.ok(script.type === undefined || script.type === "command");
    assert.equal(typeof script.command, "string");
    assert.ok(script.command.length > 0);
    assert.equal(typeof script.timeout, "number");
    assert.ok(script.timeout > 0 && script.timeout <= 3600);
    if (script.loop_limit !== undefined && script.loop_limit !== null) {
      assert.ok(Number.isInteger(script.loop_limit) && script.loop_limit > 0);
    }
  }
});

check("E2 the configured hook script exists, is the goal hook, and parses", () => {
  const file = path.join(HERE, "..", ".cursor", "hooks.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const command = cfg.hooks.stop[0].command;
  const m = command.match(/node "([^"]+)"/) || command.match(/node (\S+)/);
  assert.ok(m, `no node script in ${command}`);
  assert.ok(/goal-hook-entry\.mjs$/.test(m[1]), "the stop hook is not the goal hook");
  // The config names the owner's checkout by absolute path. On a machine that
  // does not have that checkout, the same script in this clone is the subject.
  const configuredHere = fs.existsSync(path.dirname(m[1]));
  const script = configuredHere ? m[1] : path.join(HERE, "goal-hook-entry.mjs");
  assert.ok(fs.existsSync(script), `missing ${script}`);
  const check = spawnSync(process.execPath, ["--check", script], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

check("E3 a realistic Cursor payload drives judge + follow-up", () => {
  goal.startGoal("conv-live", "the reply names the file README.md");
  // The judge is a fake here; FLASH_GOAL_JUDGE is how production names it.
  const out = runHook({
    hook_event_name: "Stop",
    conversation_id: "conv-live",
    status: "success",
    transcript: "I edited the intro but have not mentioned README.md in the reply.",
  }, fakeJudge('{"met": false, "reason": "README.md has not been named yet"}'));
  assert.match(out.followup_message, /Continue working toward the active thread goal/);
  assert.match(out.followup_message, /README\.md has not been named yet/);
  assert.equal(goal.readGoal("conv-live").turnsEvaluated, 1);
});

check("E4 no goal at all prints nothing", () => {
  const out = runHook({ conversation_id: "conv-none", transcript: "nothing here" });
  assert.equal(out.followup_message, "");
});

check("E5 a goal in another chat is never injected into this one", () => {
  // This used to assert the opposite - that a "global" goal is found from any
  // conversation. That behaviour was the bug the owner hit: a goal in chat A
  // pushed its continue-prompt into chat B. The boundary is now the contract.
  goal.startGoal("conv-elsewhere", "a condition in another chat", { global: true });
  goal.bindGoal("conv-elsewhere");
  const out = runHook({ conversation_id: "conv-unknown", transcript: "some turn" }, fakeJudge('{"met": false, "reason": "not yet"}'));
  assert.equal(out.followup_message, "", `it leaked into the wrong chat: ${out.followup_message.slice(0, 120)}`);
  goal.clearGoal("conv-elsewhere");
});

check("E6 a finished goal prints nothing on the next stop", () => {
  goal.startGoal("conv-fin", "finish me");
  const first = runHook({ conversation_id: "conv-fin", transcript: "finished" }, fakeJudge('{"met": true, "reason": "done"}'));
  assert.match(first.followup_message, /Goal complete: finish me/);
  const second = runHook({ conversation_id: "conv-fin", transcript: "again" }, fakeJudge('{"met": true, "reason": "done"}'));
  assert.equal(second.followup_message, "");
});

check("E7 a goal may run for days: the stop hook has no loop cap", () => {
  const file = path.join(HERE, "..", ".cursor", "hooks.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const script = cfg.hooks.stop.find((s) => /goal-hook-entry\.mjs/.test(String(s?.command || "")));
  assert.ok(script, "the goal hook is not in .cursor/hooks.json");
  assert.equal(script.loop_limit, null, `loop_limit is ${script.loop_limit}; null means no cap`);
  assert.ok(script.timeout >= 120, "the judge needs at least two minutes on a slow turn");
});

console.log(`goal wiring: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
