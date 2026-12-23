#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * One reviewer's edits must not be undone by a peer working in another clone, so
 * this file only CHECKS what the live tree contains. It belongs to the hook
 * runtime and adds nothing to goal.mjs.
 *
 * The `runOnce` guard order is the contract:
 *   1. no goal / not active / not ours / another project -> silent
 *   2. the owner's stop -> the goal is paused, not judged
 *   3. an aborted turn -> silent; one that ended in an error -> the next turn, unjudged
 *   4. a turn that handed work to something in flight -> silent
 *   5. the client's loop counter -> ignored
 * Verified here through `runOnce`, driven by a fake judge, so a future edit that
 * re-orders them fails rather than silently changing which one wins.
 *
 * Usage: node bridge/_proof_goal_hook_order.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-hook-order-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

let seq = 0;
function judge(json, delay = 0) {
  seq += 1;
  const file = path.join(box, `j-${seq}.mjs`);
  const write = delay ? `setTimeout(()=>process.stdout.write(${JSON.stringify(json)}),${delay});` : `process.stdout.write(${JSON.stringify(json)});`;
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{${write}});\n`, "utf8");
  return [process.execPath, file];
}
const notMet = judge('{"met":false,"reason":"not yet"}');
const ws = ["C:\\Users\\armad\\Documents\\Secondman"];

check("O1 a stop recorded in the transcript pauses the goal and never judges it", () => {
  const chat = "order-stop";
  g.startGoal(chat, "objective", { global: true, bound: chat });
  const dir = path.join(box, "stop-tr");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "c.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "error", error: "user_stopped_generation" })}\n`, "utf8");
  const out = h.runOnce({ conversationId: chat, payload: { status: "completed", transcript_path: dir, transcript: "half a sentence", workspace_roots: ws }, judgeCmd: notMet });
  assert.equal(out.followup_message, "");
  const goal = g.readGoal(chat);
  assert.equal(goal.status, "paused", `expected paused, got ${goal.status}`);
  assert.equal(goal.turnsEvaluated, 0, "a stopped turn was judged");
});

check("O2 an unfinished turn is never judged: an aborted one is left alone, a failed one goes on", () => {
  for (const [status, answer] of [["aborted", /^$/], ["error", /ended with an error/]]) {
    const chat = `order-${status}`;
    g.startGoal(chat, "objective", { global: true, bound: chat });
    const out = h.runOnce({ conversationId: chat, payload: { status, transcript: "boom", loop_count: 0, generation_id: "g1", workspace_roots: ws }, judgeCmd: notMet });
    assert.match(out.followup_message, answer, status);
    assert.equal(g.readGoal(chat).status, "active", status);
    assert.equal(g.readGoal(chat).turnsEvaluated, 0, status);
  }
});

check("O3 another project wins over a ready turn", () => {
  const chat = "order-project";
  g.startGoal(chat, "objective", { global: true, governed: false, workspace: "C:\\Users\\armad\\Documents\\Secondman" });
  g.bindGoal(chat);
  const out = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "done", generation_id: "g2", workspace_roots: ["C:\\Users\\armad\\Documents\\blooupsie"] }, judgeCmd: notMet });
  assert.equal(out.followup_message, "", "it spoke in another project");
  assert.match(g.readGoal(chat).skipReason, /another project/);
});

check("O4 a waiting turn wins over the loop cap", () => {
  const chat = "order-wait";
  g.startGoal(chat, "objective", { global: true, bound: chat });
  const out = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "The build is still running.", loop_count: 99, generation_id: "g3", workspace_roots: ws }, judgeCmd: notMet });
  assert.equal(out.followup_message, "", "it counted a waiting turn as a loop");
  assert.match(g.readGoal(chat).skipReason, /waiting/);
});

check("O5 a repeated loop_count never stops the goal", () => {
  // Cursor's counter is NOT a budget. A live Secondman chat sat at exactly 25 for 88
  // minutes receiving no judge at all - three "loop_count 25" skips, 0 prompts in the
  // hour, 16 all day. This check used to assert that behaviour; it now asserts the
  // opposite, because a counter the client stops incrementing must never be a stop.
  const chat = "order-loop";
  g.startGoal(chat, "objective", { global: true, bound: chat });
  const payload = (gen) => ({ status: "success", transcript: "real work", loop_count: 25, generation_id: gen, workspace_roots: ws });
  const first = h.runOnce({ conversationId: chat, payload: payload("g4"), judgeCmd: notMet });
  assert.match(first.followup_message, /Continue working/, "a loop_count of 25 stopped a goal");
  // And it keeps working on the next turn, still at 25.
  const second = h.runOnce({ conversationId: chat, payload: payload("g5"), judgeCmd: notMet });
  assert.match(second.followup_message, /Continue working/, "the second turn at loop_count 25 was stopped");
  // The prompt LEDGER is the real bound, and it must be the thing that stops a run.
  assert.ok(h.MAX_FOLLOWUPS_PER_HOUR > 0, "the hourly ledger cap must exist as the real bound");
});

check("O6 no goal and a foreign chat stay silent before any check", () => {
  const out = [
    h.runOnce({ conversationId: "no-such-chat", payload: { status: "success", transcript: "x" }, judgeCmd: notMet }),
    h.runOnce({ conversationId: "order-other", payload: { status: "success", transcript: "x" }, judgeCmd: notMet }),
  ];
  for (const r of out) assert.equal(r.followup_message, "");
  // ... and the goal paused by O1 answers nothing, whatever the next turn says.
  const paused = h.runOnce({ conversationId: "order-stop", payload: { status: "success", transcript: "all clean now", generation_id: "after-stop" }, judgeCmd: notMet });
  assert.equal(paused.followup_message, "", "a paused goal resumed itself");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal hook order: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
