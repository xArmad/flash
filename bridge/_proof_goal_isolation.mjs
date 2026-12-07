#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner's complaint, as a regression test: a goal's continue-prompt was
 * injected into OTHER chats. The hook had a fallback that let any conversation
 * judge any active "global" goal, and reported it under the goal's own id, so
 * the binding guard never saw the mismatch.
 *
 *   I1  chat A, no goal of its own, another chat HAS an active goal -> silent
 *   I2  a goal bound to chat A never speaks in chat B
 *   I3  chat A's own goal still gets its follow-up (the fix did not break /goal)
 *   I4  two pending goals: a chat adopts only its own, the other stays pending
 *   I5  a mis-addressed pending goal cannot steal a chat that has its own
 *   I6  the hook's output for a foreign chat is exactly {}
 *
 * Usage: node bridge/_proof_goal_isolation.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-iso-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");
const { runOnce } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const judge = (met, reason) => {
  const file = path.join(box, `j-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(JSON.stringify({ met, reason }))}));\n`, "utf8");
  return [process.execPath, file];
};

const entry = path.join(HERE, "goal-hook-entry.mjs");
const runEntry = (conversationId) => {
  const res = spawnSync(process.execPath, [entry], {
    input: JSON.stringify({ hook_event_name: "Stop", conversation_id: conversationId, status: "success" }),
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_JUDGE: `${process.execPath} ${judge(false, "not met")[1]}` },
    windowsHide: true,
  });
  return JSON.parse(res.stdout.trim());
};

check("I1 a chat with no goal of its own stays silent while another chat has one", () => {
  g.startGoal("chat-with-goal", "the other chat's objective", { global: true });
  g.bindGoal("chat-with-goal");
  const out = runEntry("innocent-chat");
  assert.equal(out.followup_message, "", `IT INJECTED: ${out.followup_message.slice(0, 120)}`);
});

check("I2 a bound goal never speaks in a different chat", () => {
  // Even called directly with the wrong conversation, runOnce must stay silent.
  const out = runOnce({
    conversationId: "wrong-chat",
    payload: { transcript: "anything" },
    judgeCmd: judge(false, "not met"),
  });
  assert.equal(out.followup_message, "", "it answered a chat it does not own");
});

check("I3 the chat's own goal still gets its follow-up", () => {
  const out = runOnce({
    conversationId: "chat-with-goal",
    payload: { transcript: "still working" },
    judgeCmd: judge(false, "not met"),
  });
  assert.match(out.followup_message, /Continue working toward the active thread goal/, "the real owner lost its follow-up");
});

check("I4 two pending goals are adopted one per chat, never both by one", () => {
  const fresh = fs.mkdtempSync(path.join(box, "adopt-"));
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  g.startGoal("pending", "first objective", { global: true });
  g.startGoal("pending-2", "second objective", { global: true });
  const a = g.linkBoundGoal("chat-a");
  const b = g.linkBoundGoal("chat-b");
  assert.ok(a && b, "a pending goal was not adopted");
  assert.notEqual(a.condition, b.condition, "both chats adopted the same goal");
  assert.equal(g.readGoal("chat-a").status, "active");
  assert.equal(g.readGoal("chat-b").status, "active");
});

check("I5 a pending goal cannot steal a chat that has its own matching goal", () => {
  const fresh = fs.mkdtempSync(path.join(box, "steal-"));
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  g.startGoal("chat-own-123", "the chat's own", { global: true });
  g.startGoal("pending", "somebody else's pending", { global: true });
  const linked = g.linkBoundGoal("chat-own-123");
  // The chat already has its own goal, so linkBoundGoal must decline to adopt
  // anything (null) - that IS the protection. The pending goal must survive
  // untouched for whoever actually typed it.
  assert.equal(linked, null, `it adopted something: ${linked?.condition}`);
  assert.equal(g.readGoal("chat-own-123").condition, "the chat's own", "the chat's own goal was replaced");
  assert.ok(g.readGoal("pending"), "the pending goal was consumed by a chat that did not need it");
});

check("I6 the hook prints exactly {} for a foreign chat", () => {
  const fresh = fs.mkdtempSync(path.join(box, "final-"));
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  g.startGoal("some-other-chat", "not this one", { global: true });
  g.bindGoal("some-other-chat");
  const out = runEntry("third-chat");
  assert.deepEqual(out, { followup_message: "" }, JSON.stringify(out));
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal isolation: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
