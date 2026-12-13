#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The SYSTEM fix for the waiting guard.
 *
 * The old guard guessed from English. In one session it was patched five times and
 * still silenced live goals: finished-worker reports, source code the agent printed,
 * "Now updating the audit, then running the checks" (its own next step), and it also
 * MISSED genuine waiting ("continue after the fan-out lands"). Every fix added a
 * sentence shape; English has more shapes than there are patches.
 *
 * The judge already reads the turn, so it now answers `phase: working|waiting` in the
 * same call. This proves the hook TRUSTS that answer:
 *
 *   J1  judge says working -> it prompts, even when the heuristic would say waiting
 *   J2  judge says waiting -> it stays quiet, even when the heuristic says working
 *   J3  the judge is TOLD what waiting means, with the errors named as examples
 *   J4  no phase in the answer -> the heuristic still applies (nothing is deleted)
 *   J5  the heuristic that remains is only a fallback, never an override
 *
 * Usage: node bridge/_proof_goal_phase.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-phase-"));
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

/** A fake judge that returns a fixed verdict, including its phase answer. */
function judgeReturning(body) {
  const file = path.join(box, `j-${Math.random().toString(36).slice(2, 8)}.mjs`);
  fs.writeFileSync(file, `process.stdout.write(${JSON.stringify(JSON.stringify(body))})`, "utf8");
  return [process.execPath, file];
}

function fresh(chat) {
  g.startGoal(chat, "an objective", { global: true, workspace: "C:\\proj\\phase" });
  g.bindGoal(chat);
}

const WS = ["C:\\proj\\phase"];

check("J1 the judge saying WORKING prompts, even when the heuristic says waiting", () => {
  const chat = "phase-working";
  fresh(chat);
  // This text trips the heuristic ("still running") but the judge read the turn and
  // said working - the judge wins, because it read intent rather than phrasing.
  const payload = { status: "success", transcript: "The build is still running in the background.", generation_id: "w1", workspace_roots: WS };
  const out = h.runOnce({ conversationId: chat, payload, judgeCmd: judgeReturning({ met: false, phase: "working", reason: "not yet" }) });
  assert.ok(String(out.followup_message || "").length > 50, "the judge said working and the hook still stayed silent");
});

check("J2 the judge saying WAITING stays quiet, even when the heuristic says working", () => {
  const chat = "phase-waiting";
  fresh(chat);
  // Plain progress text the heuristic would NOT match; the judge knows the agent
  // handed work to a subagent and said so in its reasoning.
  const payload = { status: "success", transcript: "Kicked off the audit.", generation_id: "w2", workspace_roots: WS };
  const out = h.runOnce({ conversationId: chat, payload, judgeCmd: judgeReturning({ met: false, phase: "waiting", reason: "waiting for subagents" }) });
  assert.equal(String(out.followup_message || ""), "", "the judge said waiting and the hook prompted anyway");
});

check("J3 the judge is told exactly what waiting means", () => {
  const prompt = g.evaluatorPrompt({ condition: "an objective" }, "a turn");
  assert.match(prompt, /"phase":\s*"working"\|"waiting"/, "the verdict shape does not ask for phase");
  assert.match(prompt, /phase="waiting" ONLY when/, "waiting is not defined for the judge");
  assert.match(prompt, /what it printed/, "the judge is not warned that printed output is not waiting");
  assert.match(prompt, /plans to do next/, "the judge is not warned that its own next step is not waiting");
  assert.match(prompt, /err[^\n]*toward "waiting"/i, "the judge is not told which error is worse");
});

check("J4 no phase in the answer still applies the heuristic", () => {
  const chat = "phase-missing";
  fresh(chat);
  const payload = { status: "success", transcript: "The build is still running in the background.", generation_id: "w4", workspace_roots: WS };
  const out = h.runOnce({ conversationId: chat, payload, judgeCmd: judgeReturning({ met: false, reason: "not yet" }) });
  assert.equal(String(out.followup_message || ""), "", "a judge that omits phase deleted the waiting guard entirely");
});

check("J5 a working phase resets the streak, a waiting phase advances it", () => {
  const chat = "phase-streak";
  fresh(chat);
  const waiting = judgeReturning({ met: false, phase: "waiting", reason: "waiting" });
  const working = judgeReturning({ met: false, phase: "working", reason: "not yet" });
  const payload = (gen) => ({ status: "success", transcript: "work", generation_id: gen, workspace_roots: WS });
  h.runOnce({ conversationId: chat, payload: payload("s1"), judgeCmd: waiting });
  const afterWait = Number(g.readGoal(chat).waitingSkips || 0);
  assert.ok(afterWait >= 1, `a waiting phase did not start a streak: ${afterWait}`);
  h.runOnce({ conversationId: chat, payload: payload("s2"), judgeCmd: working });
  assert.equal(Number(g.readGoal(chat).waitingSkips || 0), 0, "a working phase did not reset the streak");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal phase: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
