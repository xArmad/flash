#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner re-aimed a goal in the same chat, then changed their mind: "use the
 * older goal directions". These pin what that costs and what brings it back.
 *
 *   R1  a same-chat /goal through the real command path replaces the live goal,
 *       and the replaced goal (condition, evidence, checks) is recoverable on disk
 *   R2  `revert` restores that previous goal with its condition AND its recorded
 *       evidence/checks, and the direction it supersedes is itself recoverable
 *   R3  revert never crosses chats: it restores only this chat's previous goal
 *   R4  revert with no previous goal is a clear no-op that changes nothing
 *   R5  after a revert the judge's prompt carries the restored objective and the
 *       restored evidence, not the abandoned direction
 *   R6  the revert event names what was restored and what it superseded
 *   R7  `clear` drops the archive too, so revert cannot resurrect a cleared goal
 *   R8  a goal replaced before adoption keeps its history when the chat adopts it
 *
 * Usage: node bridge/_proof_goal_revert.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-revert-proof-"));
const CLI = path.join(HERE, "goal.mjs");
const CHAT_A = "aaaaaaaa-1111-2222-3333-444444444444";
const CHAT_B = "bbbbbbbb-1111-2222-3333-444444444444";

// A sandbox store and no real chat identity: this proof must never read or write
// the owner's live goal.
delete process.env.CURSOR_CONVERSATION_ID;
delete process.env.FLASH_GOAL_CONVERSATION;
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");

const g = await import("./goal.mjs");
const { runOnce } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A fresh store per scenario, so one case can never explain another's result. */
const fresh = (tag) => {
  const dir = fs.mkdtempSync(path.join(box, `${tag}-`));
  process.env.FLASH_GOAL_DIR = path.join(dir, "goals");
  process.env.FLASH_GOAL_CHECKS_DIR = path.join(dir, "checks");
  return dir;
};
const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], {
  encoding: "utf8",
  timeout: 60000,
  env: { ...process.env, CURSOR_CONVERSATION_ID: "", FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_CHECKS_DIR: process.env.FLASH_GOAL_CHECKS_DIR, ...env },
});
const events = () => {
  try { return fs.readFileSync(path.join(process.env.FLASH_GOAL_DIR, "events.jsonl"), "utf8"); } catch { return ""; }
};

/** The old direction, already running in CHAT_A with proof and one failed check. */
const startOld = (chat = CHAT_A, text = "OLD DIRECTION: finish the parser") => {
  g.startGoal(chat, text, { global: true, bound: chat, workspace: "C:/proj" });
  g.recordEvidence(chat, "parser suite 12/12 before the re-aim");
  g.recordVerdict(chat, { met: false, reason: "8 of 20 parser cases still fail" }, { turnKey: "gen-old" });
};

/** Re-aim this chat through the real command path (/goal → set-any pending). */
const reaim = (chat = CHAT_A, text = "NEW DIRECTION: ship the exporter") =>
  cli(["set-any", "pending", text], { CURSOR_CONVERSATION_ID: chat });

check("R1 a same-chat /goal replaces the live goal and the old one stays recoverable", () => {
  fresh("r1");
  startOld();

  const res = reaim();
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  // The documented behaviour: a second /goal in this chat replaces it. Through
  // the command path that only works when the CLI knows the chat, which Cursor
  // exports as CURSOR_CONVERSATION_ID.
  assert.match(res.stdout, /Replacing this chat's goal: OLD DIRECTION: finish the parser/, `it did not replace: ${res.stdout}`);
  assert.equal(g.readGoal(CHAT_A).condition, "NEW DIRECTION: ship the exporter", "the new direction is not the live goal");

  const archived = g.archivedGoals(CHAT_A);
  assert.equal(archived.length, 1, `expected one archived goal, found ${archived.length}`);
  const old = archived[0].goal;
  assert.equal(old.condition, "OLD DIRECTION: finish the parser");
  assert.match(old.evidence, /12\/12/, "the old goal's evidence was not kept");
  assert.ok(old.checks.some((c) => /8 of 20/.test(c.reason)), "the old goal's check history was not kept");
});

check("R2 revert restores the condition AND the evidence, and steps back through earlier goals", () => {
  const res = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /Restored/, `no restore sentence: ${res.stdout}`);

  const back = g.readGoal(CHAT_A);
  assert.equal(back.condition, "OLD DIRECTION: finish the parser", "the previous objective was not restored");
  assert.equal(back.status, "active");
  assert.match(back.evidence, /12\/12/, "the restored goal lost its evidence");
  assert.ok(back.checks.some((c) => /8 of 20/.test(c.reason)), "the restored goal lost its checks");
  assert.equal(back.lastReason, "", "a stale reason from the abandoned direction survived");

  // There is nothing earlier than the first goal in this chat, so a second revert
  // must not toggle forward to the direction just replaced.
  const again = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(again.status, 0, `exit ${again.status}: ${again.stdout}`);
  assert.match(again.stdout, /no previous goal/i, `it toggled forward instead of stopping: ${again.stdout}`);
  assert.equal(g.readGoal(CHAT_A).condition, "OLD DIRECTION: finish the parser", "a revert walked forward or lost the goal");
  assert.equal(g.archivedGoals(CHAT_A).length, 0, "the consumed archive entry was left behind");
});

check("R3 revert never reaches into another chat's goals", () => {
  fresh("r3");
  startOld(CHAT_A, "A OLD");
  reaim(CHAT_A, "A NEW");
  startOld(CHAT_B, "B OLD");
  reaim(CHAT_B, "B NEW");
  assert.equal(g.readGoal(CHAT_A).condition, "A NEW");
  assert.equal(g.readGoal(CHAT_B).condition, "B NEW");

  // This chat only, through the export; B must be untouched.
  const a = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(a.status, 0, a.stdout);
  assert.equal(g.readGoal(CHAT_A).condition, "A OLD", "chat A was not restored");
  assert.equal(g.readGoal(CHAT_B).condition, "B NEW", "chat B was changed by chat A's revert");

  // And the same while sitting in B: the env names B, so only B moves.
  const b = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_B });
  assert.equal(b.status, 0, b.stdout);
  assert.equal(g.readGoal(CHAT_B).condition, "B OLD");
  assert.equal(g.readGoal(CHAT_A).condition, "A OLD", "chat A was changed by chat B's revert");
});

check("R4 revert with no previous goal is a clear no-op", () => {
  fresh("r4");
  g.startGoal(CHAT_A, "the only goal", { global: true, bound: CHAT_A });
  const res = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /no previous goal/i, `it did not say there was nothing to restore: ${res.stdout}`);
  assert.equal(g.readGoal(CHAT_A).condition, "the only goal", "the live goal was changed");

  // No chat identity at all and no archive anywhere: refuse to guess, still a no-op.
  const blind = cli(["revert", "pending"]);
  assert.equal(blind.status, 0, `exit ${blind.status}: ${blind.stdout}`);
  assert.match(blind.stdout, /goal|chat/i, `no explanation: ${blind.stdout}`);
  assert.equal(g.readGoal(CHAT_A).condition, "the only goal", "a blind revert touched a goal");
});

check("R5 the judge sees the restored objective and its evidence after a revert", () => {
  fresh("r5");
  startOld();
  reaim();
  cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  // Prove the judge prompt itself, with no transcript: it falls back to the
  // goal's condition and recorded evidence.
  const captured = path.join(box, "judge-after-revert.txt");
  const judge = path.join(box, "judge-capture.mjs");
  fs.writeFileSync(judge, `import fs from "node:fs";let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(captured)}, s);process.stdout.write('{"met": false, "reason": "seen"}');});\n`, "utf8");
  runOnce({
    conversationId: CHAT_A,
    payload: { status: "success", generation_id: "gen-after-revert", workspace_roots: ["C:/proj"] },
    judgeCmd: [process.execPath, judge],
  });
  const seen = fs.readFileSync(captured, "utf8");
  assert.match(seen, /CONDITION:\nOLD DIRECTION: finish the parser/, "the judge was not given the restored objective");
  assert.match(seen, /parser suite 12\/12 before the re-aim/, "the judge was not given the restored evidence");
  assert.doesNotMatch(seen, /CONDITION:\nNEW DIRECTION/, "the judge was still judging the abandoned direction");
});

check("R6 the revert event names what was restored and what it superseded", () => {
  const log = events();
  assert.match(log, /"type":"revert"/, "no revert event was recorded");
  assert.match(log, /"type":"revert".*"restored":"OLD DIRECTION: finish the parser"/, `the restored goal is not named: ${log.split(/\r?\n/).filter((l) => l.includes("revert")).join(" | ")}`);
  assert.match(log, /"type":"revert".*"superseded":"NEW DIRECTION: ship the exporter"/, "the superseded goal is not named");
});

check("R7 clear drops the archive, so revert cannot resurrect a cleared goal", () => {
  fresh("r7");
  startOld();
  reaim();
  assert.equal(g.archivedGoals(CHAT_A).length, 1);
  g.clearGoal(CHAT_A);
  assert.equal(g.archivedGoals(CHAT_A).length, 0, "clear left the replaced goal recoverable");
  const res = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /no previous goal/i, `it resurrected a cleared goal: ${res.stdout}`);
  assert.equal(g.readGoal(CHAT_A), null, "a cleared goal came back");
});

check("R8 a goal replaced before adoption keeps its history when the chat adopts it", () => {  fresh("r8");
  // The owner names the goal itself (a typed label, not `pending`) and re-aims it
  // before any stop, so the record lives under the label when the chat adopts it.
  // The label must be distinctive (>= 8 chars) or adoption would refuse it as a
  // too-generic substring of any id.
  assert.equal(cli(["set-any", "chat-typed", "FIRST (typed label)"]).status, 0);
  const second = cli(["set-any", "chat-typed", "SECOND (typed label)"]);
  assert.equal(second.status, 0, second.stdout);
  assert.match(second.stdout, /Replacing this chat's goal: FIRST \(typed label\)/);
  assert.equal(g.archivedGoals("chat-typed").length, 1, "the replaced goal was not archived under its label");

  // Cursor adopts the goal for this chat (the label is inside its real id), and
  // the history must move with it - otherwise a revert from the chat finds nothing.
  const adopted = g.linkBoundGoal("aaaa-chat-typed-0000-1111-222233334444", "C:/proj");
  assert.ok(adopted, "the typed goal was not adopted");
  assert.equal(adopted.condition, "SECOND (typed label)");
  assert.equal(g.archivedGoals("chat-typed").length, 0, "the history was left behind under the old label");

  const res = cli(["revert", "aaaa-chat-typed-0000-1111-222233334444"]);
  assert.equal(res.status, 0, res.stdout);
  assert.equal(g.readGoal("aaaa-chat-typed-0000-1111-222233334444").condition, "FIRST (typed label)", "the pre-adoption goal could not be restored");
});

check("R9 the owner's sentence is a new direction, and each revert walks back one goal", () => {
  fresh("r9");
  // The literal sentence is not a control verb today: it becomes a new goal.
  assert.deepEqual(g.parseGoalText("/goal use the older goal directions in the same chat"), {
    type: "set",
    condition: "use the older goal directions in the same chat",
  });
  assert.deepEqual(g.parseGoalText("/goal revert"), { type: "revert" });
  // ...and a sentence that merely starts with the word is still a condition.
  assert.deepEqual(g.parseGoalText("/goal revert the migration by hand"), { type: "set", condition: "revert the migration by hand" });

  startOld(CHAT_A, "direction ONE");
  reaim(CHAT_A, "direction TWO");
  reaim(CHAT_A, "use the older goal directions in the same chat");
  assert.equal(g.readGoal(CHAT_A).condition, "use the older goal directions in the same chat");

  // First revert returns to the goal the sentence displaced...
  cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(g.readGoal(CHAT_A).condition, "direction TWO");
  // ...and a second revert walks on to the older direction, not forward again.
  cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  const restored = g.readGoal(CHAT_A);
  assert.equal(restored.condition, "direction ONE", "the older direction was not reached");
  assert.match(restored.evidence, /12\/12/, "walking back lost the old goal's evidence");

  // The command text is free-form, so an agent can reach `set-any pending <verb>`.
  // A bare control word must be the verb (restore), not a goal named after it.
  reaim(CHAT_A, "direction TWO");
  const viaSet = cli(["set-any", "pending", "revert"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(viaSet.status, 0, viaSet.stdout);
  assert.match(viaSet.stdout, /Restored this chat's previous goal: direction ONE/, `set-any revert started a goal instead of restoring: ${viaSet.stdout}`);
  assert.equal(g.readGoal(CHAT_A).condition, "direction ONE");
});

check("R10 any replacement archives, not just the CLI path", () => {
  // The bug: archiving lived only in the CLI's `set`, so a replacement made by the
  // hook (or any direct startGoal call) destroyed the previous goal and revert had
  // nothing to restore - while the CLI path printed "(kept for /goal revert)".
  fresh("r10");
  g.startGoal(CHAT_A, "FIRST: the suite passes", { global: true });
  g.bindGoal(CHAT_A);
  g.recordEvidence(CHAT_A, "proof: 98/98");
  g.recordVerdict(CHAT_A, { met: false, reason: "one check to go" });
  // Replace through the API directly, exactly as the hook would.
  g.startGoal(CHAT_A, "SECOND: an entirely different direction", { global: true });
  const archived = g.archivedGoals(CHAT_A);
  assert.equal(archived.length, 1, `the replaced goal was not archived (found ${archived.length})`);
  assert.match(archived[0].goal.condition, /FIRST: the suite passes/);
  const back = g.revertGoal(CHAT_A);
  assert.match(back.says, /Restored this chat's previous goal: FIRST/);
  assert.ok(!/replacing: FIRST/.test(back.says), `the message names the restored goal as replaced: ${back.says}`);
  assert.match(back.says, /replacing: SECOND/, `the message does not name what it superseded: ${back.says}`);
  const live = g.readGoal(CHAT_A);
  assert.match(live.condition, /FIRST/);
  assert.match(live.evidence, /98\/98/, "the restored goal lost its evidence");
  assert.equal(live.checks.length, 1, "the restored goal lost its check history");
});

fs.rmSync(box, { recursive: true, force: true });

console.log(`goal revert: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
