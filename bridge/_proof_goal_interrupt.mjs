#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner's four interruptions, each as its own regression test:
 *
 *   P1  a goal from another PROJECT never speaks in this chat
 *   P2  an aborted / errored / user-stopped turn is never followed up
 *   P3  a turn waiting on subagents or background work is never followed up
 *   P4  the same generation is answered once, not twice
 *   P5  Cursor's loop_count ceiling is respected
 *   P6  a chat with its own goal still gets its follow-up (nothing over-blocked)
 *   P7  a second /goal in this chat replaces this chat's goal (recorded first)
 *
 * Usage: node bridge/_proof_goal_interrupt.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-int-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");
const { runOnce, waitingForBackground, turnStateOf, detectUserStop, transcriptTurnStatus } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const judge = (met = false) => {
  const file = path.join(box, `j-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(JSON.stringify({ met, reason: met ? "done" : "not yet" }))}));\n`, "utf8");
  return [process.execPath, file];
};
const run = (conversationId, payload) => runOnce({ conversationId, payload, judgeCmd: judge() });

check("P0 the owner stopping the generation is detected and respected", () => {
  // The phrasings Cursor actually writes when the owner stops a turn, measured
  // from 440 real `turn_ended` rows: "User aborted request" (most common),
  // "user_stopped_generation", "User aborted/interrupted manually."
  for (const reason of ["User aborted request", "user_stopped_generation", "User aborted/interrupted manually."]) {
    const dir = fs.mkdtempSync(path.join(box, "tr-stop-"));
    fs.writeFileSync(path.join(dir, "c.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "error", error: reason })}\n`, "utf8");
    assert.ok(detectUserStop({ transcript_path: dir }), `not recognised as a stop: ${reason}`);
  }
  // A bare abort with no reason is an interruption, not an instruction. Cursor
  // records both a Stop and an interruption this way, so only the reason decides.
  const bare = fs.mkdtempSync(path.join(box, "tr-bare-"));
  fs.writeFileSync(path.join(bare, "c.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "aborted" })}\n`, "utf8");
  assert.equal(detectUserStop({ transcript_path: bare }), "", "a bare abort was treated as an owner stop");
  // A usage limit or a provider error is not a stop either.
  const quota = fs.mkdtempSync(path.join(box, "tr-quota-"));
  fs.writeFileSync(path.join(quota, "c.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "error", error: "You've hit your usage limit" })}\n`, "utf8");
  assert.equal(detectUserStop({ transcript_path: quota }), "", "a usage limit was treated as an owner stop");
  // A clean transcript is not a stop.
  const clean = fs.mkdtempSync(path.join(box, "tr-clean-"));
  fs.writeFileSync(path.join(clean, "c.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "success" })}\n`, "utf8");
  assert.equal(detectUserStop({ transcript_path: clean }), "");
});

check("P0b a stopped goal goes quiet AND stays quiet on later clean turns", () => {
  g.startGoal("chat-stop", "an objective", { global: true, workspace: "C:\\Users\\armad\\Documents\\Secondman" });
  g.bindGoal("chat-stop");
  const dir = fs.mkdtempSync(path.join(box, "tr2-"));
  // A stop the owner actually pressed, in the phrasing Cursor really writes. A bare
  // `aborted` row is what an INTERRUPTION looks like, so it is not a stop.
  fs.writeFileSync(path.join(dir, "c.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "error", error: "User aborted request" })}\n`, "utf8");
  const stopped = run("chat-stop", { transcript_path: dir, conversation_id: "chat-stop", workspace_roots: ["C:\\Users\\armad\\Documents\\Secondman"] });
  assert.equal(stopped.followup_message, "", "it prompted after a manual stop");
  const goal = g.readGoal("chat-stop");
  assert.equal(goal.status, "paused", `expected paused after a stop, got ${goal.status}`);
  assert.ok(goal.stoppedByUserAt, "the stop was not recorded");
  // A later, perfectly clean turn must not resurrect it.
  const later = run("chat-stop", { status: "success", transcript: "all good now", generation_id: "gen-later", workspace_roots: ["C:\\Users\\armad\\Documents\\Secondman"] });
  assert.equal(later.followup_message, "", "a stopped goal resumed itself on a later turn");
  assert.equal(g.readGoal("chat-stop").status, "paused");
  // Only an explicit resume brings it back.
  g.resumeGoal("chat-stop");
  assert.equal(g.readGoal("chat-stop").status, "active");
  assert.equal(g.readGoal("chat-stop").stoppedByUserAt, null, "resume did not clear the stop");
});

check("P0c impossible is resumable, and a stop is never judged impossible", () => {
  // The live failure: a manual STOP was judged impossible, and impossible used to
  // be terminal, so the goal could never come back.
  const fresh = fs.mkdtempSync(path.join(box, "imp-"));
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  g.startGoal("chat-imp", "an objective", { global: true });
  g.bindGoal("chat-imp");
  g.recordVerdict("chat-imp", { met: false, impossible: true, reason: "blocked until the user says continue" });
  assert.equal(g.readGoal("chat-imp").status, "impossible");
  const back = g.resumeGoal("chat-imp");
  assert.equal(back?.status, "active", "impossible could not be resumed");
  assert.equal(g.readGoal("chat-imp").status, "active");
  assert.equal(g.readGoal("chat-imp").completedReason, "", "the old impossible reason survived");
  // And the judge's contract must forbid the mistake that caused it.
  const prompt = g.evaluatorPrompt({ condition: "x" }, "the owner stopped the run");
  assert.match(prompt, /manual stop by the owner is NOT a hard blocker/i);
});

check("P1 a goal from another project never speaks in this chat", () => {
  g.startGoal("chat-secondman", "Secondman mission", { global: true, workspace: "C:\\Users\\armad\\Documents\\Secondman" });
  g.bindGoal("chat-secondman");
  // Same chat id reused in a different project directory: must stay silent.
  const out = run("chat-secondman", { status: "success", transcript: "working", workspace_roots: ["C:\\Users\\armad\\Documents\\blooupsie"] });
  assert.equal(out.followup_message, "", `IT SPOKE ACROSS PROJECTS: ${out.followup_message.slice(0, 100)}`);
});

check("P2 an aborted, errored or user-stopped turn is never followed up", () => {
  for (const status of ["aborted", "cancelled", "interrupted", "error", "failed"]) {
    const out = run("chat-secondman", { status, transcript: "I was cut off", workspace_roots: ["C:\\Users\\armad\\Documents\\Secondman"] });
    assert.equal(out.followup_message, "", `it injected after a "${status}" turn`);
  }
});

check("P3 a turn waiting on subagents or background work is never followed up", () => {
  const phrases = [
    "I'll continue working after the subagents come back from their work.",
    "Waiting for the background task to finish before proceeding.",
    "The build is still running; once it completes I will check the output.",
    "I've left the harvest running in the background.",
  ];
  for (const transcript of phrases) {
    assert.ok(waitingForBackground(transcript), `not recognised as waiting: ${transcript}`);
    const out = run("chat-secondman", { status: "success", transcript, workspace_roots: ["C:\\Users\\armad\\Documents\\Secondman"] });
    assert.equal(out.followup_message, "", `it interrupted a waiting turn: ${transcript}`);
  }
  // The opposite failure matters as much: an agent describing its OWN progress
  // must still be followed up, or the goal silently stalls.
  for (const transcript of ["still working", "I am still working through the failures", "I made progress on the parser."]) {
    assert.equal(waitingForBackground(transcript), "", `false positive on ordinary progress: ${transcript}`);
  }
});

check("P4 the same generation is answered once, not twice", () => {
  // Earlier checks in this file leave `chat-secondman` bound to another project and
  // possibly mid-turn. Give P4 its own chat and workspace so it tests duplicate
  // suppression, not the state a neighbour check left behind.
  const fresh = fs.mkdtempSync(path.join(box, "p4-"));
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  process.env.FLASH_GOAL_CHECKS_DIR = path.join(fresh, "checks");
  const chat = "chat-dup";
  g.startGoal(chat, "a real objective", { global: true, workspace: "C:\\proj\\dup" });
  g.bindGoal(chat);
  const payload = { status: "success", transcript: "normal work, no waiting", generation_id: "gen-42", workspace_roots: ["C:\\proj\\dup"] };
  const first = run(chat, payload);
  assert.match(first.followup_message, /Continue working/, `the first stop should have answered (skip: ${g.readGoal(chat).skipReason || "none"})`);
  const second = run(chat, payload);
  assert.equal(second.followup_message, "", "the same generation was answered twice");
});

check("P5 Cursor's loop_count ceiling is respected", () => {
  const out = run("chat-secondman", { status: "success", transcript: "normal work", loop_count: 99, generation_id: "gen-99" });
  assert.equal(out.followup_message, "", "it ignored loop_count");
});

check("P6 a chat's own goal still gets its follow-up", () => {
  g.clearGoal("chat-secondman");
  g.startGoal("chat-alive", "a real objective", { global: true, workspace: "C:\\Users\\armad\\Documents\\Secondman" });
  g.bindGoal("chat-alive");
  const out = run("chat-alive", { status: "success", transcript: "made progress", generation_id: "gen-1", workspace_roots: ["C:\\Users\\armad\\Documents\\Secondman"] });
  assert.match(out.followup_message, /Continue working/, "the real owner lost its follow-up");
});

check("P7 a second /goal in this chat replaces this chat's goal, not the refusal that used to block it", () => {
  // This used to assert the opposite - that any second goal was refused with exit
  // 64 while ANY goal was live anywhere. That guard blocked a legitimate new goal
  // in a different chat whenever another chat had one (observed live with three
  // running), and it made a re-aimed /goal in the same chat impossible too. The
  // rule now is one goal per chat: a second /goal in the same conversation
  // replaces it, and the old record's condition is written to the event log first.
  const cli = path.join(HERE, "goal.mjs");
  const chat = "chat-p7";
  g.startGoal(chat, "the first objective", { global: true, bound: chat });
  const out = spawnSync(process.execPath, [cli, "set", chat, "the second objective"], {
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR },
  });
  assert.equal(out.status, 0, `exit ${out.status}: ${out.stdout}`);
  assert.match(out.stdout, /Replacing this chat's goal: the first objective/, "it did not say it replaced the old goal");
  assert.equal(g.readGoal(chat).condition, "the second objective");
  assert.equal(g.readGoal(chat).status, "active");
  const events = fs.readFileSync(path.join(process.env.FLASH_GOAL_DIR, "events.jsonl"), "utf8");
  assert.match(events, /"type":"replace".*"condition":"the first objective"/, "the replaced goal was not recorded in the event log");
});

check("turnStatus mapping is exact", () => {
  assert.equal(turnStateOf({ status: "success" }), "ok");
  assert.equal(turnStateOf({ status: "aborted" }), "aborted");
  assert.equal(turnStateOf({ status: "error" }), "error");
  assert.equal(turnStateOf({}), "ok", "a payload with no status must not block older clients");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal interrupt: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
