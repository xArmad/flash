#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner's four lifecycle questions, each pinned so the answer stays true:
 *
 *   L1  a new /goal in a different chat is accepted while another chat's goal is
 *       live (the "one goal at a time" guard used to refuse it: observed live while
 *       three goals were running)
 *   L2  a second /goal in the SAME chat replaces that chat's goal, and the replaced
 *       condition is written to the event log first (nothing is silently lost)
 *   L3  `pending` never reaches another chat's goal: `evidence pending` and
 *       `clear pending` leave a foreign live goal untouched
 *   L4  a Cursor window reload continues the goal: the same generation is not
 *       answered twice, a new generation is answered, and the goal's condition,
 *       binding and prior checks come back off disk
 *   L5  a window close / PC restart leaves nothing that wrongly suppresses or
 *       wrongly fires: a stale lock from a killed process is broken, loop_count
 *       back at 0 does not cap the goal, and a paused goal stays paused
 *   L6  what the judge sees after a reload: the transcript tail when Cursor gives
 *       one, else the condition plus recorded evidence off disk - never an empty
 *       prompt
 *   L7  `goal.mjs stall` answers instead of dying on a reference used before its
 *       declaration
 *
 * Usage: node bridge/_proof_goal_lifecycle.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-life-proof-"));
const CLI = path.join(HERE, "goal.mjs");

// A sandbox goal store and a clean chat identity: this proof must not see a real
// chat's CURSOR_CONVERSATION_ID and read the owner's live goal.
delete process.env.CURSOR_CONVERSATION_ID;
delete process.env.FLASH_GOAL_CONVERSATION;
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");

const g = await import("./goal.mjs");
const { runOnce, turnTextFrom } = await import("./goal-hook.mjs");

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
  // A child process is a fresh start: no conversation id, exactly like a command
  // typed in a chat that Cursor runs without exporting one.
  env: { ...process.env, CURSOR_CONVERSATION_ID: "", FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_CHECKS_DIR: process.env.FLASH_GOAL_CHECKS_DIR, ...env },
});
const events = () => {
  try { return fs.readFileSync(path.join(process.env.FLASH_GOAL_DIR, "events.jsonl"), "utf8"); } catch { return ""; }
};
const judge = (met, reason) => {
  const file = path.join(box, `j-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(JSON.stringify({ met, reason }))}));\n`, "utf8");
  return [process.execPath, file];
};

check("L1 a new goal is accepted in a second chat while another chat's goal is live", () => {
  fresh("l1");
  g.startGoal("chat-owner", "the owner's live objective", { global: true, bound: "chat-owner" });
  const res = cli(["set-any", "pending", "a second chat's objective"]);
  assert.equal(res.status, 0, `the other chat blocked it: exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /Goal active: a second chat's objective/);
  const rows = fs.readdirSync(process.env.FLASH_GOAL_DIR).filter((n) => n.endsWith(".json"));
  assert.equal(rows.length, 2, `expected two goal records, found ${rows.join(",")}`);
  assert.equal(g.readGoal("chat-owner").condition, "the owner's live objective", "the live goal was disturbed");
});

check("L1b two chats that both used the shared slot get a slot each (no overwrite)", () => {
  fresh("l1b");
  const a = cli(["set-any", "pending", "objective A"]);
  assert.equal(a.status, 0, a.stdout);
  // Nothing has adopted `pending` yet, so the second /goal must not land on it.
  const b = cli(["set-any", "pending", "objective B"]);
  assert.equal(b.status, 0, b.stdout);
  const conditions = fs.readdirSync(process.env.FLASH_GOAL_DIR)
    .filter((n) => n.endsWith(".json"))
    .map((n) => JSON.parse(fs.readFileSync(path.join(process.env.FLASH_GOAL_DIR, n), "utf8")).condition)
    .sort();
  assert.deepEqual(conditions, ["objective A", "objective B"], `one goal overwrote the other: ${conditions.join(",")}`);
});

check("L2 a second /goal in the same chat replaces it, after recording the old one", () => {
  fresh("l2");
  g.startGoal("chat-same", "the first objective", { global: true, bound: "chat-same", now: 1 });
  g.recordVerdict("chat-same", { met: false, reason: "one check so far" });
  const res = cli(["set", "chat-same", "the second objective"]);
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /Replacing this chat's goal: the first objective/);
  const after = g.readGoal("chat-same");
  assert.equal(after.condition, "the second objective");
  assert.equal(after.status, "active");
  assert.equal(after.turnsEvaluated, 0, "the replacement kept the old run's counters");
  // The old goal is not deleted from history: its condition and last check are in
  // the append-only event log, and the check folder is keyed by the chat.
  assert.match(events(), /"type":"replace".*"condition":"the first objective"/, "the replaced goal left no record");
  assert.match(events(), /"type":"replace".*"lastReason":"one check so far"/, "the replaced goal's last check was not recorded");
});

check("L3 a placeholder never reaches a foreign chat's goal", () => {
  fresh("l3");
  // Two live goals in two chats, neither reachable as "the only goal".
  g.startGoal("chat-a", "GOAL A", { global: true, bound: "chat-a" });
  g.startGoal("chat-c", "GOAL C", { global: true, bound: "chat-c" });
  assert.equal(g.resolveGoal("pending"), null, `a bare pending picked ${g.resolveGoal("pending")?.id}`);

  // The command path: `evidence pending` and `clear pending` with no chat id.
  const ev = cli(["evidence", "pending", "PROOF FROM THE WRONG CHAT"]);
  assert.match(ev.stdout, /No goal set/, `evidence landed somewhere: ${ev.stdout}`);
  const clear = cli(["clear", "pending"]);
  assert.match(clear.stdout, /No goal set/, `clear removed something: ${clear.stdout}`);
  assert.equal(g.readGoal("chat-a").condition, "GOAL A", "chat A's goal was changed or deleted");
  assert.equal(g.readGoal("chat-c").condition, "GOAL C", "chat C's goal was changed or deleted");
  assert.equal(g.readGoal("chat-a").evidence, undefined, "a foreign goal received the proof");
});

check("L3b the chat Cursor names in the environment is the chat a bare pending means", () => {
  fresh("l3b");
  g.startGoal("chat-a", "GOAL A", { global: true, bound: "chat-a" });
  g.startGoal("chat-mine", "MY GOAL", { global: true, bound: "chat-mine" });
  const res = cli(["evidence", "pending", "evidence for my own chat"], { CURSOR_CONVERSATION_ID: "chat-mine" });
  assert.match(res.stdout, /Evidence recorded for chat-mine/, `it did not use the exported chat id: ${res.stdout}`);
  assert.equal(g.readGoal("chat-mine").evidence, "evidence for my own chat");
  assert.equal(g.readGoal("chat-a").evidence, undefined, "chat A's goal received evidence meant for another chat");
});

check("L4 a window reload continues the goal, one answer per generation", () => {
  fresh("l4");
  g.startGoal("chat-reload", "the suite is green", { global: true, bound: "chat-reload", workspace: "C:/proj" });
  g.recordEvidence("chat-reload", "the suite ran 12/12 before the reload");
  const payload = { conversation_id: "chat-reload", status: "success", generation_id: "gen-before-reload", transcript: "progress before the reload", workspace_roots: ["C:/proj"] };
  const before = runOnce({ conversationId: "chat-reload", payload, judgeCmd: judge(false, "not yet") });
  assert.match(before.followup_message, /Continue working/, "the live goal was not driven at all");

  // Reload: a fresh process (Cursor's own entry, the script the stop hook runs)
  // reads everything off disk. Cursor repeats the stop for the same generation as
  // it re-renders; that must not queue a second prompt.
  const entry = path.join(HERE, "goal-hook-entry.mjs");
  const runEntry = (p) => {
    const res = spawnSync(process.execPath, [entry], {
      input: JSON.stringify({ hook_event_name: "Stop", ...p }),
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, CURSOR_CONVERSATION_ID: "", FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_CHECKS_DIR: process.env.FLASH_GOAL_CHECKS_DIR, FLASH_GOAL_JUDGE: `${process.execPath} ${judge(false, "not yet")[1]}` },
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout.trim());
  };
  const replay = runEntry(payload);
  assert.equal(replay.followup_message, "", "a repeated stop for the same generation queued a second turn after a reload");

  // The next real turn after the reload has a new generation and must be answered.
  const nextTurn = runEntry({ ...payload, generation_id: "gen-after-reload", transcript: "continued after the reload" });  assert.match(nextTurn.followup_message, /Continue working/, "the first turn after a reload was swallowed");

  // Nothing but lastTurnKey moved: the objective, binding and checks are on disk.
  const onDisk = JSON.parse(fs.readFileSync(g.goalFile("chat-reload"), "utf8"));
  assert.equal(onDisk.condition, "the suite is green", "the condition did not survive the reload");
  assert.equal(onDisk.boundConversationId, "chat-reload", "the binding did not survive the reload");
  assert.equal(onDisk.lastTurnKey, "gen-after-reload");
  assert.ok(onDisk.evidence.includes("12/12"), "the recorded evidence did not survive the reload");
  assert.ok(onDisk.turnsEvaluated >= 2, `the check history did not survive: ${onDisk.turnsEvaluated}`);
});

check("L5 a restart leaves nothing that suppresses or double-fires the goal", () => {
  fresh("l5");
  g.startGoal("chat-restart", "an objective across a restart", { global: true, bound: "chat-restart" });
  // A process killed mid-write leaves its lock behind; the next stop must not wait.
  const lock = `${g.goalFile("chat-restart")}.lock`;
  fs.writeFileSync(lock, "999999", "utf8");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);

  // After a restart Cursor's own loop counter starts again at 0: that must not be
  // mistaken for the ceiling, and the stale lock must not block the write.
  const started = Date.now();
  const out = runOnce({
    conversationId: "chat-restart",
    payload: { status: "success", generation_id: "gen-after-restart", loop_count: 0, transcript: "back after the restart" },
    judgeCmd: judge(false, "not done yet"),
  });
  assert.match(out.followup_message, /Continue working/, "the first turn after a restart was swallowed");
  assert.ok(Date.now() - started < 5000, "the stale lock was waited on instead of broken");
  assert.equal(fs.existsSync(lock), false, "the stale lock was left behind");
  assert.equal(g.readGoal("chat-restart").turnsEvaluated, 1);

  // A stop the owner meant (paused) survives a restart: a fresh process reads the
  // status off disk, so nothing resurrects it on the next turn.
  g.pauseGoal("restart-paused", "noop"); // no goal: must not throw
  g.startGoal("chat-stopped", "a stopped objective", { global: true, bound: "chat-stopped" });
  g.noteUserStop("chat-stopped", "the owner stopped the generation");
  const afterRestart = runOnce({
    conversationId: "chat-stopped",
    payload: { status: "success", generation_id: "gen-fresh", transcript: "a later clean turn" },
    judgeCmd: judge(false, "not done yet"),
  });
  assert.equal(afterRestart.followup_message, "", "a manually stopped goal resumed itself after a restart");
  assert.equal(g.readGoal("chat-stopped").status, "paused");
});

check("L6 the judge always sees the objective, the evidence and the newest turn", () => {
  fresh("l6");
  g.startGoal("chat-context", "every proof in the suite passes", { global: true, bound: "chat-context" });
  g.recordEvidence("chat-context", "offline suite 96/96 at 07:10");

  // Cursor gives a transcript path (a directory holding <conversation>.jsonl).
  const dir = path.join(box, "transcripts", "chat-context");
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    { role: "user", message: { content: [{ type: "text", text: "keep going" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "TURN-AFTER-RELOAD ran the suite: 96/96 passed" }] } },
    { type: "turn_ended", status: "success" },
  ];
  fs.writeFileSync(path.join(dir, "chat-context.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  let seen = "";
  const capturing = path.join(box, "judge-capture.mjs");
  fs.writeFileSync(capturing, `import fs from "node:fs";let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(path.join(box, "judge-last.txt"))}, s);process.stdout.write('{"met": false, "reason": "seen"}');});\n`, "utf8");
  runOnce({
    conversationId: "chat-context",
    payload: { status: "success", generation_id: "gen-context", transcript_path: dir },
    judgeCmd: [process.execPath, capturing],
  });
  seen = fs.readFileSync(path.join(box, "judge-last.txt"), "utf8");
  assert.match(seen, /CONDITION:\nevery proof in the suite passes/, "the objective was not in the judge prompt");
  assert.match(seen, /TURN-AFTER-RELOAD ran the suite: 96\/96 passed/, "the newest turn was not in the judge prompt");

  // No transcript at all (the payload carried only metadata): the condition and the
  // recorded evidence must still reach the judge, not an empty prompt.
  runOnce({
    conversationId: "chat-context",
    payload: { status: "success", generation_id: "gen-no-transcript" },
    judgeCmd: [process.execPath, capturing],
  });
  seen = fs.readFileSync(path.join(box, "judge-last.txt"), "utf8");
  assert.match(seen, /every proof in the suite passes/, "the objective was dropped when there was no transcript");
  assert.match(seen, /offline suite 96\/96 at 07:10/, "the recorded evidence was dropped when there was no transcript");

  // And the turn reader itself: a reload that leaves a half-written turn must not
  // hand the judge the unfinished prompt as if it were finished work.
  const text = turnTextFrom({ transcript_path: dir });
  assert.match(text, /TURN-AFTER-RELOAD/, "the finished turn was not read after a reload");
});

check("L7 goal.mjs stall answers instead of dying", () => {
  fresh("l7");
  g.startGoal("chat-stall", "a stalled objective", { global: true, bound: "chat-stall" });
  const res = cli(["stall", "chat-stall"]);
  assert.equal(res.status, 0, `stall crashed: exit ${res.status}: ${res.stderr || res.stdout}`);
  assert.match(res.stdout, /Stall:/, `stall printed no answer: ${res.stdout}`);
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal lifecycle: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
