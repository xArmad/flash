#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 600000
 *
 * ROUND 2 — the goal system end to end, run the way Cursor runs it.
 *
 * Every other goal proof drives one function. This one drives the whole system
 * through a long simulated session: the `/goal` command starts a goal, real Stop
 * payloads (every key this machine's hook has recorded Cursor sending) arrive as
 * processes, a transcript grows on disk, and the judge is always a local stub.
 * No network, no live goal store, no live goal id.
 *
 *   L  a full lifecycle, every step through the hook, with a second chat running
 *   X  the interruption matrix: user stop, window reload, restart, redelivery,
 *      truncated transcript, deleted transcript, garbage judge, judge timeout,
 *      full disk, goal file deleted between turns
 *   M  ten chats with ten goals at once; ten chats with none; ten pending goals
 *   S  a long soak in one chat, then a run that never completes
 *   W  the workspace folder renamed, then a different project opened
 *   R  the recap on real, paused, paused-by-stall, and corrupted state
 *
 * Usage: node bridge/_proof_goal_chaos.mjs [--turns=500] [--quick]
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deliver,
  events,
  fixedJudge,
  fullDiskPreload,
  garbageJudge,
  goalCli,
  goalFiles,
  injections,
  makeSandbox,
  scriptedJudge,
  slowJudge,
  startViaCommand,
  storeBytes,
  stopPayload,
  transcriptFor,
  turnJudge,
  useSandbox,
  bytesIn,
} from "./chaos/support.mjs";

const ARGV = process.argv.slice(2);
const QUICK = ARGV.includes("--quick");
const TURNS = Number((ARGV.find((a) => a.startsWith("--turns=")) || "").split("=")[1] || (QUICK ? 120 : 500));

const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-chaos-"));
const WS = "C:\\Users\\armad\\Documents\\chaos-project";
const WS_MOVED = "C:\\Users\\armad\\Documents\\chaos-project-renamed";
const WS_OTHER = "C:\\Users\\armad\\Documents\\chaos-other-project";
const STARTED = Date.now();

useSandbox(makeSandbox(box, "bootstrap"));
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

// ---- reporting --------------------------------------------------------------
const cells = [];
function record(name, ok, detail = "") {
  cells.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  :: ${String(detail).slice(0, 500)}`}`);
}
async function cell(name, fn) {
  try { await fn(); record(name, true); } catch (error) { record(name, false, error?.message || String(error)); }
}

const chatId = (tag, block) => {
  const head = tag.repeat(8).slice(0, 8);
  const tail = tag.repeat(12).slice(0, 12);
  return `${head}-${block}-4${block.slice(1)}-8${block.slice(1)}-${tail}`;
};

// ============================================================================
// L — a full lifecycle, driven only through the hook
// ============================================================================
const life = useSandbox(makeSandbox(box, "lifecycle"));
const CHAT_A = chatId("a", "1111");
const CHAT_B = chatId("b", "2222");
const LIFE_COND = "the parser round-trips every sample file and the suite is green";

await cell("L1 `set-any pending` starts one unbound goal and spends no judge call", async () => {
  const out = startViaCommand(life, LIFE_COND);
  assert.equal(out.code, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /Goal active/, out.stdout);
  assert.deepEqual(goalFiles(life), ["pending.json"]);
  const goal = JSON.parse(fs.readFileSync(path.join(life.goals, "pending.json"), "utf8"));
  assert.equal(goal.status, "active");
  assert.equal(goal.boundConversationId, "");
  assert.equal(goal.global, true);
  assert.equal(goal.turnsEvaluated, 0);
  assert.equal(injections(life, CHAT_A), 0);
});

const lifeTx = transcriptFor(life, CHAT_A);
const lifeJudge = scriptedJudge(life, [
  { met: false, reason: "step 1 done; two samples still fail" },
  { met: false, reason: "step 2 done; the round-trip check has not run" },
  { met: true, reason: "round-trip check printed 12/12 and the suite printed 107 passed" },
  { met: true, reason: "must never be consulted again" },
]);
const lifeStop = (gen, loop, extra = {}) => deliver(
  stopPayload({ chat: CHAT_A, generation: gen, loop, roots: [WS], transcript: lifeTx.file, ...extra }),
  { env: life.env, judge: lifeJudge.file },
);

await cell("L2 the first stop adopts the pending goal, judges once, and prompts once", async () => {
  lifeTx.appendTurn("Step 1: wrote the parser, two samples still fail.");
  const res = await lifeStop("gen-a-1", 0);
  assert.equal(res.code, 0, res.stderr);
  assert.ok(res.json, `no JSON: ${res.stdout}`);
  assert.match(res.json.followup_message, /active thread goal/, res.json.followup_message);
  assert.ok(res.json.followup_message.includes(LIFE_COND), "the objective is missing from the follow-up");
  assert.ok(goalFiles(life).includes(`${CHAT_A}.json`), `not adopted: ${JSON.stringify(goalFiles(life))}`);
  assert.ok(!goalFiles(life).includes("pending.json"), "the pending slot survived adoption");
  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.boundConversationId, CHAT_A);
  assert.equal(goal.turnsEvaluated, 1);
  assert.equal(goal.lastTurnKey, "gen-a-1");
  assert.equal(injections(life, CHAT_A), 1);
  assert.equal(lifeJudge.calls(), 1);
});

await cell("L3 a second chat stopping mid-lifecycle receives nothing and writes nothing", async () => {
  const otherTx = transcriptFor(life, CHAT_B);
  otherTx.appendTurn("Unrelated work in a different chat.");
  const res = await deliver(
    stopPayload({ chat: CHAT_B, generation: "gen-b-1", roots: [WS], transcript: otherTx.file }),
    { env: life.env, judge: lifeJudge.file },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.json?.followup_message, "", `chat B was prompted: ${res.json?.followup_message}`);
  assert.equal(lifeJudge.calls(), 1, "chat B spent a judge call");
  assert.equal(g.readGoal(CHAT_B), null, "chat B got a goal it never set");
  assert.equal(injections(life, CHAT_B), 0);
});

await cell("L4 turn 2 is judged on its own generation, and the judge's reason reaches the worker", async () => {
  lifeTx.appendTurn("Step 2: three samples pass, the round-trip check has not run.");
  const res = await lifeStop("gen-a-2", 1);
  assert.match(res.json?.followup_message || "", /active thread goal/, JSON.stringify(res.json));
  assert.match(res.json.followup_message, /round-trip check has not run/, "the judge's reason was not carried into the follow-up");
  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.turnsEvaluated, 2);
  assert.equal(goal.status, "active");
  assert.equal(injections(life, CHAT_A), 2);
});

await cell("L5 the met verdict completes exactly once and is never judged again", async () => {
  lifeTx.appendTurn("Round-trip check printed 12/12; suite printed 107 passed.");
  const res = await lifeStop("gen-a-3", 2);
  assert.match(res.json?.followup_message || "", /Goal complete:/, JSON.stringify(res.json));
  assert.match(res.json.followup_message, /12\/12/, "the completion reason is missing");
  let goal = g.readGoal(CHAT_A);
  assert.equal(goal.status, "completed");
  assert.equal(goal.turnsEvaluated, 3);
  assert.ok(goal.completedAt, "completedAt was not recorded");
  assert.equal(injections(life, CHAT_A), 3);
  const spent = lifeJudge.calls();
  const after = await lifeStop("gen-a-4", 3);
  assert.equal(after.json?.followup_message, "", "a completed goal spoke again");
  assert.equal(lifeJudge.calls(), spent, "a completed goal was judged again");
  goal = g.readGoal(CHAT_A);
  assert.equal(goal.turnsEvaluated, 3, "a completed goal was judged again");
});

await cell("L6 the event log tells the same narrative, in order", async () => {
  const log = events(life);
  const types = log.map((e) => e.type);
  assert.ok(types.includes("hook-invoked"), "no delivery proof was logged");
  assert.equal(types.filter((t) => t === "judged").length, 2, `judged=${types.filter((t) => t === "judged").length}`);
  assert.equal(types.filter((t) => t === "finished:completed").length, 1, "completion was logged more than once");
  const adopt = log.find((e) => e.type === "bind" && e.from === "pending");
  assert.ok(adopt, "the pending -> chat binding is not recorded");
  assert.equal(log.filter((e) => e.type === "hook-invoked").length, 5, "not every stop was logged");
  const order = log.filter((e) => e.conversationId === CHAT_A).map((e) => e.type);
  assert.ok(order.indexOf("bind") < order.indexOf("judged"), `bind came after the first judgement: ${order.join(",")}`);
});

await cell("L7 status tells the same story the log does", async () => {
  const res = goalCli(["status", CHAT_A], { env: life.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Goal complete:/, res.stdout);
  assert.match(res.stdout, /checks: 3/, res.stdout);
  assert.match(res.stdout, /12\/12/, res.stdout);
});

// ============================================================================
// X — the interruption matrix
// ============================================================================
/** One chat, already adopted and bound, ready to be interrupted. */
function armed(name) {
  const sb = useSandbox(makeSandbox(box, name));
  const tag = String(name.charCodeAt(0) % 6 === 0 ? 1 : name.charCodeAt(0) % 6);
  const chat = chatId(tag === 1 ? "a" : tag === 2 ? "b" : tag === 3 ? "c" : tag === 4 ? "d" : tag === 5 ? "e" : "f", `${tag}${name.charCodeAt(1) % 9}${tag}${name.charCodeAt(2) % 9}`.slice(0, 4));
  const tx = transcriptFor(sb, chat);
  g.startGoal(chat, "the objective survives the interruption", { global: true, bound: chat, workspace: WS });
  tx.appendTurn("Turn 1: work in progress.");
  return { sb, chat, tx, judge: fixedJudge(sb, { met: false, reason: "work in progress" }) };
}

await cell("X1 a manual stop pauses the goal, and a resume drives it again", async () => {
  const a = armed("x1aa");
  const before = injections(a.sb, a.chat);
  const res = await deliver(stopPayload({ chat: a.chat, generation: "gen-x1-1", status: "error", extra: { error: "User aborted request" }, roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.json?.followup_message, "", "it prompted after a manual stop");
  let goal = g.readGoal(a.chat);
  assert.equal(goal.status, "paused", `a manual stop must pause the goal, got ${goal.status}`);
  assert.ok(goal.stoppedByUserAt, "the stop was not recorded as the owner's");
  assert.equal(goal.turnsEvaluated, 0, "a stopped turn was judged");
  assert.equal(injections(a.sb, a.chat), before, "the stop was counted as an injection");
  // A later clean turn must NOT resurrect it on its own: this is the loop the owner
  // reported ("I paused and paused and it kept coming back").
  a.tx.appendTurn("Turn 2: the owner typed a new request.");
  const next = await deliver(stopPayload({ chat: a.chat, generation: "gen-x1-2", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(next.json?.followup_message || "", "", "a stopped goal resumed itself on a later turn");
  assert.equal(g.readGoal(a.chat).status, "paused", "a later turn un-paused a stopped goal");
  // Only an explicit resume brings it back, and then a turn drives it again.
  g.resumeGoal(a.chat);
  a.tx.appendTurn("Turn 3: work after the resume.");
  const resumed = await deliver(stopPayload({ chat: a.chat, generation: "gen-x1-3", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.match(resumed.json?.followup_message || "", /active thread goal/, "resume did not bring the goal back");
});

await cell("X1b a stop recorded in the transcript pauses the goal and is never judged", async () => {
  // This is the owner pressing STOP as Cursor records it: `turn_ended` with a
  // non-success status. Unlike a bare `status: "aborted"` it is an instruction to
  // stay quiet, so the goal pauses and only an explicit resume revives it.
  const a = armed("x1bb");
  const before = injections(a.sb, a.chat);
  a.tx.appendTurn("Half an answer, then the owner stopped.", "error", "User aborted request");
  const res = await deliver(stopPayload({ chat: a.chat, generation: "gen-x1b-1", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(res.json?.followup_message, "", "it prompted after a stop in the transcript");
  const goal = g.readGoal(a.chat);
  assert.equal(goal.status, "paused", `status after a transcript stop is "${goal.status}"`);
  assert.ok(goal.stoppedByUserAt, "the manual stop was not recorded");
  assert.equal(goal.turnsEvaluated, 0, "a stopped turn was judged");
  assert.equal(injections(a.sb, a.chat), before, "the stop was counted as an injection");
  a.tx.appendTurn("Turn 2: the owner typed a new request.");
  const next = await deliver(stopPayload({ chat: a.chat, generation: "gen-x1b-2", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(next.json?.followup_message, "", "a stopped goal restarted itself on a later turn");
  assert.equal(goal.status, "paused");
});

await cell("X2 a window reload (new generation, same conversation) keeps driving", async () => {
  const a = armed("x2bb");
  const firstStop = await deliver(stopPayload({ chat: a.chat, generation: "gen-x2-1", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.match(firstStop.json?.followup_message || "", /active thread goal/, "the baseline stop did not prompt");
  const reload = await deliver(
    stopPayload({ chat: a.chat, generation: "gen-x2-after-reload", loop: 0, roots: [WS], transcript: a.tx.file }),
    { env: a.sb.env, judge: a.judge },
  );
  assert.match(reload.json?.followup_message || "", /active thread goal/, `the goal went silent after a reload: ${reload.json?.followup_message} (skip=${g.readGoal(a.chat).skipReason})`);
  assert.equal(g.readGoal(a.chat).turnsEvaluated, 2);
});

await cell("X3 a redelivered stop never doubles the prompt; a restart with a new one does drive", async () => {
  const a = armed("x3cc");
  const payload = stopPayload({ chat: a.chat, generation: "gen-x3-same", roots: [WS], transcript: a.tx.file });
  const one = await deliver(payload, { env: a.sb.env, judge: a.judge });
  assert.match(one.json?.followup_message || "", /active thread goal/);
  const before = injections(a.sb, a.chat);
  const two = await deliver(payload, { env: a.sb.env, judge: a.judge });
  assert.equal(two.json?.followup_message, "", "the same stop was answered twice");
  assert.equal(injections(a.sb, a.chat), before, "the same stop was injected twice");
  assert.equal(g.readGoal(a.chat).turnsEvaluated, 1);
  const third = await deliver(stopPayload({ chat: a.chat, generation: "gen-x3-next", loop: 0, roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.match(third.json?.followup_message || "", /active thread goal/, "a new turn after a restart was silenced");
});

await cell("X4 a transcript truncated mid-row does not crash, and is judged once", async () => {
  const a = armed("x4dd");
  a.tx.appendTurn("Turn 2: a long answer that a crash cuts in half.");
  a.tx.truncateMidRow();
  const res = await deliver(stopPayload({ chat: a.chat, generation: "gen-x4-1", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(res.code, 0, `exit ${res.code}: ${res.stderr}`);
  assert.ok(res.json, `no JSON on a truncated transcript: ${res.stdout}`);
  assert.equal(typeof res.json.followup_message, "string");
  const goal = g.readGoal(a.chat);
  assert.equal(goal.status, "active");
  assert.equal(goal.turnsEvaluated, 1, "a truncated transcript was not judged exactly once");
});

await cell("X5 a transcript deleted mid-run keeps judging from the recorded evidence", async () => {
  const a = armed("x5ee");
  a.tx.remove();
  const res = await deliver(stopPayload({ chat: a.chat, generation: "gen-x5-1", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(res.code, 0, res.stderr);
  assert.ok(res.json, `no JSON: ${res.stdout}`);
  assert.match(res.json.followup_message || "", /active thread goal/, "a missing transcript silenced a live goal");
  assert.equal(g.readGoal(a.chat).turnsEvaluated, 1);
});

await cell("X6 a judge answering garbage pauses after three tries and never crashes", async () => {
  const sb = useSandbox(makeSandbox(box, "x6"));
  const chat = chatId("f", "6666");
  const tx = transcriptFor(sb, chat);
  g.startGoal(chat, "garbage judge objective", { global: true, bound: chat, workspace: WS });
  const judge = garbageJudge(sb);
  const messages = [];
  for (let i = 1; i <= 3; i += 1) {
    tx.appendTurn(`Turn ${i}: more work.`);
    const res = await deliver(stopPayload({ chat, generation: `gen-x6-${i}`, roots: [WS], transcript: tx.file }), { env: sb.env, judge });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(res.json, `no JSON: ${res.stdout}`);
    if (res.json.followup_message) messages.push(res.json.followup_message);
  }
  const goal = g.readGoal(chat);
  assert.equal(goal.status, "paused", `status=${goal.status}`);
  assert.equal(goal.consecutiveFailures, 3, `failures=${goal.consecutiveFailures}`);
  assert.match(goal.lastReason, /evaluation failed/, goal.lastReason);
  assert.equal(messages.length, 1, `${messages.length} messages for three garbage verdicts`);
  assert.match(messages[0], /Goal paused:/, messages[0]);
  const silent = await deliver(stopPayload({ chat, generation: "gen-x6-4", roots: [WS], transcript: tx.file }), { env: sb.env, judge });
  assert.equal(silent.json?.followup_message, "", "a paused goal spoke again");
});

await cell("X7 a judge timeout is survived within a bound, and pauses the goal", async () => {
  const sb = useSandbox(makeSandbox(box, "x7"));
  const chat = chatId("e", "7777");
  const tx = transcriptFor(sb, chat);
  g.startGoal(chat, "slow judge objective", { global: true, bound: chat, workspace: WS });
  const judge = slowJudge(sb, 5000);
  const env = { ...sb.env, FLASH_GOAL_JUDGE_TIMEOUT_MS: "700" };
  const times = [];
  for (let i = 1; i <= 3; i += 1) {
    tx.appendTurn(`Turn ${i}: work the judge will not answer in time.`);
    const res = await deliver(stopPayload({ chat, generation: `gen-x7-${i}`, roots: [WS], transcript: tx.file }), { env, judge });
    assert.equal(res.code, 0, res.stderr);
    assert.ok(res.json, "no JSON on a judge timeout");
    times.push(res.ms);
  }
  const goal = g.readGoal(chat);
  assert.equal(goal.status, "paused", `status=${goal.status}`);
  assert.match(goal.lastReason, /evaluation failed/, goal.lastReason);
  assert.ok(Math.max(...times) < 4000, `a timed-out judge held a stop for ${Math.max(...times)}ms`);
  assert.equal(goal.turnsEvaluated, 0, "a failed evaluation was counted as a check");
});

await cell("X8 an unwritable state folder goes quiet and never double-injects one stop", async () => {
  const a = armed("x8qq");
  const preload = fullDiskPreload(a.sb);
  const payload = stopPayload({ chat: a.chat, generation: "gen-x8-1", roots: [WS], transcript: a.tx.file });
  const before = injections(a.sb, a.chat);
  const [one, two] = await Promise.all([
    deliver(payload, { env: a.sb.env, judge: a.judge, preload }),
    deliver(payload, { env: a.sb.env, judge: a.judge, preload }),
  ]);
  assert.equal(one.code, 0, `exit ${one.code}: ${one.stderr}`);
  assert.equal(two.code, 0, `exit ${two.code}: ${two.stderr}`);
  assert.ok(one.json && two.json, "a full disk produced no JSON at all");
  const delivered = [one, two].filter((r) => r.json?.followup_message).length;
  assert.ok(delivered <= 1, `a full disk injected ${delivered} prompts for one stop`);
  assert.equal(injections(a.sb, a.chat), before, "the ledger grew while the store was unwritable");
});

await cell("X9 the goal file deleted between turns is reported, not invented", async () => {
  const a = armed("x9rr");
  fs.rmSync(path.join(a.sb.goals, `${a.chat}.json`), { force: true });
  const res = await deliver(stopPayload({ chat: a.chat, generation: "gen-x9-1", roots: [WS], transcript: a.tx.file }), { env: a.sb.env, judge: a.judge });
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(res.json, { followup_message: "" }, `it spoke for a goal that no longer exists: ${res.stdout}`);
  const status = goalCli(["status", a.chat], { env: a.sb.env });
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /No goal set/, status.stdout);
  assert.equal(fs.existsSync(path.join(a.sb.goals, `${a.chat}.json`)), false, "a deleted goal was resurrected");
});

// ============================================================================
// M — many chats at once
// ============================================================================
const timing = {};

await cell("M1 ten chats, ten goals, stopping at once: one goal each, no cross-talk", async () => {
  const sb = useSandbox(makeSandbox(box, "m1"));
  const chats = Array.from({ length: 10 }, (_, i) => chatId("1", `${i + 1}111`.slice(0, 4)));
  const judge = fixedJudge(sb, { met: false, reason: "each chat still has work of its own" });
  const stops = [];
  for (const [i, chat] of chats.entries()) {
    const out = startViaCommand(sb, `objective number ${i + 1} for ${chat}`, { chat });
    assert.equal(out.code, 0, out.stdout + out.stderr);
    const tx = transcriptFor(sb, chat);
    tx.appendTurn(`Work on objective ${i + 1}.`);
    stops.push({ chat, tx, gen: `gen-m1-${i + 1}` });
  }
  const started = Date.now();
  const results = await Promise.all(stops.map((s) => deliver(
    stopPayload({ chat: s.chat, generation: s.gen, roots: [WS], transcript: s.tx.file, session: `sess-${s.chat}` }),
    { env: sb.env, judge },
  )));
  timing.m1 = Date.now() - started;
  for (const [i, res] of results.entries()) {
    assert.equal(res.code, 0, `chat ${i + 1} exit ${res.code}: ${res.stderr}`);
    assert.match(res.json?.followup_message || "", /active thread goal/, `chat ${i + 1} got no prompt`);
    assert.ok(res.json.followup_message.includes(`objective number ${i + 1} for ${chats[i]}`), `chat ${i + 1} was handed another chat's objective`);
  }
  assert.equal(goalFiles(sb).length, 10, `goals=${JSON.stringify(goalFiles(sb))}`);
  const conditions = new Set();
  for (const [i, chat] of chats.entries()) {
    const goal = g.readGoal(chat);
    assert.ok(goal, `chat ${i + 1} lost its goal`);
    assert.equal(goal.boundConversationId, chat);
    assert.equal(goal.condition, `objective number ${i + 1} for ${chat}`);
    assert.equal(goal.turnsEvaluated, 1);
    conditions.add(goal.condition);
    assert.equal(injections(sb, chat), 1);
  }
  assert.equal(conditions.size, 10, "two chats share one objective");
  console.log(`      M1: 10 simultaneous stops, wall time ${timing.m1}ms (hook timeout 300000ms)`);
});

await cell("M2 ten chats with no goal receive nothing, and adopt nothing", async () => {
  const sb = useSandbox(makeSandbox(box, "m2"));
  const owner = chatId("2", "9999");
  g.startGoal(owner, "the only goal on the machine", { global: true, bound: owner, workspace: WS });
  const judge = fixedJudge(sb, { met: false, reason: "not met" });
  const chats = Array.from({ length: 10 }, (_, i) => chatId("3", `${i + 1}222`.slice(0, 4)));
  const started = Date.now();
  const results = await Promise.all(chats.map((chat) => {
    const tx = transcriptFor(sb, chat);
    tx.appendTurn(`Unrelated chat ${chat} finished a turn.`);
    return deliver(stopPayload({ chat, generation: `gen-m2-${chat}`, roots: [WS], transcript: tx.file, session: `s-${chat}` }), { env: sb.env, judge });
  }));
  timing.m2 = Date.now() - started;
  for (const [i, res] of results.entries()) {
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.json, { followup_message: "" }, `goal-less chat ${i + 1} was prompted: ${res.json?.followup_message}`);
    assert.equal(g.readGoal(chats[i]), null, `goal-less chat ${i + 1} had a goal written into it`);
  }
  assert.equal(goalFiles(sb).length, 1, `goals=${JSON.stringify(goalFiles(sb))}`);
  assert.equal(g.readGoal(owner).turnsEvaluated, 0, "a goal-less chat judged the only goal");
  console.log(`      M2: 10 simultaneous goal-less stops, wall time ${timing.m2}ms`);
});

await cell("M3 ten pending goals, ten chats stopping at once: no goal adopted twice", async () => {
  const sb = useSandbox(makeSandbox(box, "m3"));
  const judge = fixedJudge(sb, { met: false, reason: "still working" });
  const chats = Array.from({ length: 10 }, (_, i) => chatId("4", `${i + 1}333`.slice(0, 4)));
  for (let i = 0; i < chats.length; i += 1) {
    const out = startViaCommand(sb, `pending objective number ${i + 1}`);
    assert.equal(out.code, 0, `set-any ${i + 1}: ${out.stdout}${out.stderr}`);
  }
  assert.equal(goalFiles(sb).length, 10, `pending goals=${JSON.stringify(goalFiles(sb))}`);
  const results = await Promise.all(chats.map((chat) => {
    const tx = transcriptFor(sb, chat);
    tx.appendTurn(`Chat ${chat} finished a turn before any adoption.`);
    return deliver(stopPayload({ chat, generation: `gen-m3-${chat}`, roots: [WS], transcript: tx.file, session: `s-${chat}` }), { env: sb.env, judge });
  }));
  const seen = new Map();
  const duplicated = [];
  for (const [i, chat] of chats.entries()) {
    const res = results[i];
    assert.equal(res.code, 0, res.stderr);
    assert.ok(res.json, `chat ${i + 1} printed no JSON`);
    const goal = g.readGoal(chat);
    if (!goal) {
      assert.equal(res.json.followup_message, "", `chat ${i + 1} was prompted without a goal`);
      continue;
    }
    assert.equal(goal.boundConversationId, chat, `a goal in chat ${i + 1} is bound to ${goal.boundConversationId}`);
    if (seen.has(goal.condition)) duplicated.push(`${goal.condition}: ${seen.get(goal.condition)} and ${chat}`);
    else seen.set(goal.condition, chat);
    assert.ok(res.json.followup_message.includes(goal.condition), `chat ${i + 1} was prompted for a different objective`);
  }
  assert.equal(duplicated.length, 0, `one pending goal was adopted twice: ${duplicated.join("; ")}`);
  assert.equal(seen.size, 10, `only ${seen.size}/10 pending goals were adopted`);
});

// ============================================================================
// S — the soak
// ============================================================================
const SOAK_CHAT = chatId("5", "cccc");
let soakEnv = null;
await cell(`S1 a ${TURNS}-turn soak: bounded, valid, terminal exactly once`, async () => {
  const sb = useSandbox(makeSandbox(box, "soak"));
  soakEnv = sb.env;
  const tx = transcriptFor(sb, SOAK_CHAT);
  const goalClause = "the soak objective is finished and the suite is green";
  g.startGoal(SOAK_CHAT, goalClause, { global: true, bound: SOAK_CHAT, workspace: WS });

  const plan = [];
  for (let i = 1; i <= TURNS; i += 1) {
    if (i === TURNS) plan.push({ kind: "met", i });
    else if (i % 25 === 0) plan.push({ kind: "waiting", i });
    else if (i % 37 === 0) plan.push({ kind: "stop", i });
    else plan.push({ kind: "notmet", i });
  }
  const judged = plan.filter((p) => p.kind === "notmet" || p.kind === "met");
  // The deliberate stall (turns 101-103) is answered by its own stub, so the
  // general judge repeats the same answer only for those three turns.
  const stallTurns = new Set([101, 102, 103]);
  const judge = turnJudge(sb, { metTurn: TURNS, metReason: `suite printed 107 passed and the soak finished at turn ${TURNS}` });
  const judgeCmd = [process.execPath, judge];
  // The same stubborn answer, for the one deliberate stall.
  const stallJudge = fixedJudge(sb, { met: false, reason: "no new evidence: the same failing check" });
  const ledger = path.join(sb.goals, ".hook", "injected.log");
  let injected = 0;
  let paused = 0;
  let pauses = 0;

  const before = storeBytes(sb);
  const beforeEvents = bytesIn(sb.goals);
  // The per-hour cap is real and only binds at high turn rates; whether a soak
  // reaches it is a timing fact, not a behaviour under test (S2 proves the cap).
  // So when it interrupts the soak, count the skip honestly and compress the
  // rolling hour - exactly as an hour of wall clock would - before going on.
  let capSkips = 0;
  try {
    for (const [n, step] of plan.entries()) {
      if (step.kind === "waiting") {
        const out = h.runOnce({
          conversationId: SOAK_CHAT,
          payload: { status: "success", transcript: "Two subagents will report back when they finish; I am waiting on them.", loop_count: n % 25 },
          judgeCmd,
        });
        assert.equal(out.followup_message, "", "a waiting turn was prompted");
        continue;
      }
      if (step.kind === "stop") {
        // The owner presses STOP: the transcript records `turn_ended: aborted`.
        tx.appendTurn("Half an answer, then the owner stopped.", "error", "User aborted request");
        const out = h.runOnce({
          conversationId: SOAK_CHAT,
          payload: { status: "success", transcript_path: tx.file, loop_count: n % 25 },
          judgeCmd,
        });
        assert.equal(out.followup_message, "", "it prompted after the owner stopped the run");
        pauses += 1;
        assert.equal(g.readGoal(SOAK_CHAT).status, "paused", "a manual stop did not pause the goal");
        paused += 1;
        assert.ok(g.resumeGoal(SOAK_CHAT), "the goal could not be resumed");
        continue;
      }
      if (step.i % 60 === 0) g.amendGoal(SOAK_CHAT, `also keep step ${step.i} covered by the same proof`);
      // One real stall, once: the same evidence judged "not met" three times in a
      // row must pause the goal, and a resume must let it continue. This is the
      // only time the soak reuses a verdict.
      const stalled = step.i >= 101 && step.i <= 103;
      const out = h.runOnce({
        conversationId: SOAK_CHAT,
        payload: { status: "success", transcript: `Turn ${step.i}: stage ${step.i} finished, suite still green.`, loop_count: n % 25 },
        judgeCmd: stalled ? [process.execPath, stallJudge] : judgeCmd,
      });
      const message = out.followup_message || "";
      if (/active thread goal/.test(message)) injected += 1;
      // A sustained stall pauses the goal after STALL_LIMIT identical checks.
      // That is correct behaviour, and a real session resumes it; do the same so
      // the soak measures the lifecycle rather than stopping at one stall. The
      // only message a paused goal may emit is the one that reports the pause.
      if (g.readGoal(SOAK_CHAT).status === "paused") {
        assert.match(message, /^Goal paused:|^$/, `a paused goal emitted a prompt: ${message.slice(0, 80)}`);
        paused += 1;
        assert.ok(g.resumeGoal(SOAK_CHAT), "a stalled goal could not be resumed");
      }
      // The hourly cap: count the skip and compress the rolling hour, so the soak
      // continues as it would after an hour of real work.
      if (!message && /prompts in the last hour/.test(String(g.readGoal(SOAK_CHAT).skipReason || ""))) {
        capSkips += 1;
        try { fs.rmSync(ledger, { force: true }); } catch { /* absent */ }
      }
    }
  } finally {
    /* nothing to restore: the cap is read from the module's own constant */
  }

  const goal = g.readGoal(SOAK_CHAT);
  // + two of the three deliberate-stall checks (the third pauses the goal).
  const checked = judged.length + 2 - capSkips;
  assert.ok(goal.turnsEvaluated <= judged.length + 2, `turnsEvaluated=${goal.turnsEvaluated} exceeds every judged turn`);
  assert.ok(goal.turnsEvaluated >= judged.length + 2 - capSkips - 20, `turnsEvaluated=${goal.turnsEvaluated} lost judged turns (cap-skips=${capSkips})`);
  assert.equal(goal.checks.length, 50, `checks array=${goal.checks.length}`);
  // `amend` runs only on a judged turn, so a turn that is also waiting or a stop
  // doesn't get one.
  const amendedTurns = plan.filter((p) => (p.kind === "notmet" || p.kind === "met") && p.i % 60 === 0).length;
  assert.equal(goal.amendments.length, amendedTurns, `amendments=${goal.amendments.length} expected ${amendedTurns}`);
  assert.equal(goal.status, "completed", `the soak ended as ${goal.status}`);
  assert.ok(goal.completedReason.includes("107 passed"), goal.completedReason);
  const finished = events(sb).filter((e) => String(e.type).startsWith("finished:"));
  assert.equal(finished.filter((e) => e.type === "finished:completed").length, 1, `completion events=${finished.filter((e) => e.type === "finished:completed").length}`);
  assert.ok(injected + capSkips >= goal.turnsEvaluated, `injected=${injected} cap-skips=${capSkips} judged=${goal.turnsEvaluated}`);
  assert.ok(injected + capSkips <= goal.turnsEvaluated + 3, `injected=${injected} cap-skips=${capSkips} judged=${goal.turnsEvaluated}`);
  assert.equal(pauses, plan.filter((p) => p.kind === "stop").length);
  const stallEvents = events(sb).filter((e) => e.type === "stall");
  assert.ok(paused - pauses >= 1, `the deliberate stall never paused the goal (pauses=${paused - pauses})`);
  assert.ok(stallEvents.length >= 1, "a pause that paused for no progress was not logged as a stall");
  timing.soakLifecycle = { turns: TURNS, judged: goal.turnsEvaluated, injected, capSkips, stallsResumed: paused - pauses };
  console.log(`      S1 lifecycle: ${goal.turnsEvaluated} judged, ${injected} prompted, ${capSkips} cap skip(s), ${pauses} stop(s) resumed, ${paused - pauses} stall pause(s) resumed`);

  for (const name of goalFiles(sb)) {
    const parsed = JSON.parse(fs.readFileSync(path.join(sb.goals, name), "utf8"));
    assert.equal(parsed.status, "completed", `${name} ended as ${parsed.status}`);
    assert.ok(g.STATUSES.includes(parsed.status), `${name} has status ${parsed.status}`);
  }
  const checkCount = fs.readdirSync(path.join(sb.checks, SOAK_CHAT)).length;
  assert.equal(checkCount, goal.turnsEvaluated, `check history=${checkCount} judged=${goal.turnsEvaluated}`);
  assert.ok(fs.statSync(path.join(sb.goals, "events.jsonl")).size <= 1024 * 1024 + 64 * 1024, "events.jsonl was not rotated");
  const ledgerSize = fs.statSync(path.join(sb.goals, ".hook", "injected.log")).size;
  assert.ok(ledgerSize < 256 * 1024 + 64 * 1024, `injection ledger=${ledgerSize} bytes`);

  const growth = storeBytes(sb) - before;
  const eventGrowth = bytesIn(sb.goals) - beforeEvents;
  const per100 = (growth / TURNS) * 100;
  timing.soakGrowth = { growth, per100, eventGrowth, turns: TURNS };
  console.log(`      S1: state growth ${(growth / 1024).toFixed(1)} KB over ${TURNS} turns = ${(per100 / 1024).toFixed(1)} KB per 100 turns`);
  console.log(`      S1: events.jsonl(+.1) ${(eventGrowth / 1024).toFixed(1)} KB, check-history files ${checkCount}, ledger ${(ledgerSize / 1024).toFixed(1)} KB`);
  assert.ok(per100 < 40 * 1024, `${(per100 / 1024).toFixed(1)} KB per 100 turns is unbounded growth`);
});

await cell("S2 the hourly cap bounds a run that never completes", async () => {
  const sb = useSandbox(makeSandbox(box, "soak-cap"));
  const chat = chatId("6", "dddd");
  g.startGoal(chat, "a goal that never completes", { global: true, bound: chat, workspace: WS });
  const judge = fixedJudge(sb, { met: false, reason: "still not met" });
  const cap = h.MAX_FOLLOWUPS_PER_HOUR;
  assert.ok(Number.isFinite(cap) && cap > 0, `cap=${cap}`);
  const ledger = path.join(sb.goals, ".hook", "injected.log");
  // The reachable bound on one continuous run is the per-minute production rate,
  // not `cap`: every judgement spawns the judge, so a real run gets through a few
  // dozen turns in an hour. Pre-fill the rolling hour to the cap, as a run that
  // had really reached it would look, and prove the next turn is refused and says
  // why - then that dropping below the cap lets the same goal prompt again.
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const now = Date.now();
  const rows = Array.from({ length: cap }, () => `${now - 60_000}\t${chat}`);
  rows.push(`${now - 2 * 3600_000}\t${chat}`);
  fs.writeFileSync(ledger, `${rows.join("\n")}\n`, "utf8");
  assert.equal(h.injectionsLastHour(chat), cap, "the rolling hour miscounts");
  const refused = h.runOnce({
    conversationId: chat,
    payload: { status: "success", transcript: "one turn too many", loop_count: 0, generation_id: "gen-cap-refused" },
    judgeCmd: [process.execPath, judge],
  });
  assert.equal(refused.followup_message, "", "the cap did not stop an injection");
  assert.match(g.readGoal(chat).skipReason, /prompts in the last hour/, g.readGoal(chat).skipReason);
  assert.equal(g.readGoal(chat).turnsEvaluated, 0, "a capped turn still spent a judge call");
  fs.writeFileSync(ledger, `${now - 60_000}\t${chat}\n`, "utf8");
  const allowed = h.runOnce({
    conversationId: chat,
    payload: { status: "success", transcript: "a normal turn below the cap", loop_count: 0, generation_id: "gen-cap-allowed" },
    judgeCmd: [process.execPath, judge],
  });
  assert.match(allowed.followup_message || "", /active thread goal/, "a goal below the cap lost its prompt");
  timing.cap = cap;
});

// ============================================================================
// W — rename, move, another project
// ============================================================================
await cell("W1 a renamed workspace is a different project: a bound goal goes quiet and says why", async () => {
  const sb = useSandbox(makeSandbox(box, "w1"));
  const chat = chatId("7", "eeee");
  const tx = transcriptFor(sb, chat);
  g.startGoal(chat, "the goal belongs to one project", { global: true, bound: chat, workspace: WS });
  tx.appendTurn("Turn 1: work in the original folder.");
  const judge = fixedJudge(sb, { met: false, reason: "still working" });
  const baseline = await deliver(stopPayload({ chat, generation: "gen-w1-1", roots: [WS], transcript: tx.file }), { env: sb.env, judge });
  assert.match(baseline.json?.followup_message || "", /active thread goal/, "the baseline stop did not prompt");
  // `sameWorkspace` compares normalised paths, and a rename is a new path: the
  // goal must NOT be carried into it (that is the rule that keeps one project's
  // objective out of another). The failure to avoid is silence with no reason.
  tx.appendTurn("Turn 2: the same chat reopened on the renamed copy.");
  const moved = await deliver(stopPayload({ chat, generation: "gen-w1-2", roots: [WS_MOVED], transcript: tx.file }), { env: sb.env, judge });
  assert.equal(moved.json?.followup_message, "", "the goal followed the folder into a project it was never bound to");
  const goal = g.readGoal(chat);
  assert.equal(goal.status, "active", "a skip must not change the goal's status");
  assert.match(goal.skipReason, /another project/, `the silence has no reason: skipReason=${JSON.stringify(goal.skipReason)}`);
  // Returning to the original path still drives it: the goal was never lost.
  tx.appendTurn("Turn 3: back on the original path.");
  const back = await deliver(stopPayload({ chat, generation: "gen-w1-3", roots: [WS], transcript: tx.file }), { env: sb.env, judge });
  assert.match(back.json?.followup_message || "", /active thread goal/, "the goal could not resume on its own project");
  assert.equal(g.readGoal(chat).turnsEvaluated, 2, "the round trip lost a judgement");
});

await cell("W2 after the move the goal still never speaks in another chat", async () => {
  const sb = useSandbox(makeSandbox(box, "w2"));
  const owner = chatId("8", "1212");
  const stranger = chatId("9", "3434");
  const judge = fixedJudge(sb, { met: false, reason: "not met" });
  g.startGoal(owner, "the owner's objective", { global: true, bound: owner, workspace: WS });
  const tx = transcriptFor(sb, stranger);
  tx.appendTurn("A different chat opened on the renamed copy.");
  const res = await deliver(stopPayload({ chat: stranger, generation: "gen-w2-1", roots: [WS_MOVED], transcript: tx.file }), { env: sb.env, judge });
  assert.equal(res.json?.followup_message, "", "the goal spoke in another project");
  assert.equal(g.readGoal(stranger), null, "a goal was created in the stranger chat");
});

await cell("W3 a goal bound to another project is silent and says why", async () => {
  const sb = useSandbox(makeSandbox(box, "w3"));
  const chat = chatId("a", "5656");
  const judge = fixedJudge(sb, { met: false, reason: "not met" });
  g.startGoal(chat, "a foreign-project objective", { global: true, bound: chat, workspace: WS_OTHER });
  const tx = transcriptFor(sb, chat);
  tx.appendTurn("The same chat reopened on a different project.");
  const res = await deliver(stopPayload({ chat, generation: "gen-w3-1", roots: [WS], transcript: tx.file }), { env: sb.env, judge });
  assert.equal(res.json?.followup_message, "", "a foreign-project goal reached this project");
  assert.match(g.readGoal(chat).skipReason, /another project/, `skipReason=${g.readGoal(chat).skipReason}`);
});

await cell("W4 check history is never lost across a rename and back", async () => {
  const sb = useSandbox(makeSandbox(box, "w4"));
  const chat = chatId("b", "7878");
  const tx = transcriptFor(sb, chat);
  const judge = fixedJudge(sb, { met: false, reason: "still working" });
  g.startGoal(chat, "history survives a move", { global: true, bound: chat, workspace: WS });
  tx.appendTurn("Turn 1.");
  const first = await deliver(stopPayload({ chat, generation: "gen-w4-1", roots: [WS], transcript: tx.file }), { env: sb.env, judge });
  assert.match(first.json?.followup_message || "", /active thread goal/, "the first stop did not prompt");
  // Away: skipped, not judged, and nothing written that a reader could mis-take.
  tx.appendTurn("Turn 2, on the renamed copy.");
  const away = await deliver(stopPayload({ chat, generation: "gen-w4-2", roots: [WS_MOVED], transcript: tx.file }), { env: sb.env, judge });
  assert.equal(away.json?.followup_message, "", "a foreign project's turn was prompted");
  assert.equal(g.readGoal(chat).turnsEvaluated, 1, "a skipped turn was judged");
  // Back: the goal and its history are intact, and the next turn continues from there.
  tx.appendTurn("Turn 3, back on the original path.");
  const home = await deliver(stopPayload({ chat, generation: "gen-w4-3", roots: [WS], transcript: tx.file }), { env: sb.env, judge });
  assert.match(home.json?.followup_message || "", /active thread goal/, "the goal did not resume on its own project");
  const goal = g.readGoal(chat);
  assert.equal(goal.turnsEvaluated, 2, `turnsEvaluated=${goal.turnsEvaluated}`);
  assert.equal(goal.status, "active");
  assert.equal(fs.readdirSync(path.join(sb.checks, chat)).length, 2, "a check record was lost across the move");
  assert.ok(goal.checks.length === 2, `checks array=${goal.checks.length}`);
});

await cell("W5 a goal bound to a parent folder is not adopted by a sibling project", async () => {
  // `sameWorkspace` accepts a path that ends with the other (`x/chaos-project`
  // matches `chaos-project`), which is deliberate for a nested workspace root.
  // The dangerous direction is the reverse: a goal bound to a broad parent must
  // not speak in an unrelated child, and a sibling must never match.
  const sb = useSandbox(makeSandbox(box, "w5"));
  const chat = chatId("c", "8989");
  const judge = fixedJudge(sb, { met: false, reason: "not met" });
  g.startGoal(chat, "a parent-folder objective", { global: true, bound: chat, workspace: "C:\\Users\\armad\\Documents" });
  const tx = transcriptFor(sb, chat);
  tx.appendTurn("The same chat opened on an unrelated sibling.");
  const res = await deliver(stopPayload({ chat, generation: "gen-w5-1", roots: ["C:\\Users\\armad\\Desktop\\unrelated"], transcript: tx.file }), { env: sb.env, judge });
  assert.equal(res.json?.followup_message, "", "a parent-folder goal reached an unrelated sibling");
  assert.match(g.readGoal(chat).skipReason, /another project/, `skipReason=${g.readGoal(chat).skipReason}`);
});

// ============================================================================
// R — the recap
// ============================================================================
await cell("R1 status on the soak goal tells the whole truth", async () => {
  assert.ok(soakEnv, "the soak did not run, so there is no state to recap");
  const res = goalCli(["status", SOAK_CHAT], { env: soakEnv });
  assert.equal(res.code, 0, res.stderr);
  const json = goalCli(["--json", "status", SOAK_CHAT], { env: soakEnv });
  assert.equal(json.code, 0, json.stderr);
  const row = JSON.parse(json.stdout);
  // Whatever the soak reached first - the met turn, or the hourly cap - the recap
  // must name the same state the record holds and the same reason the last check
  // gave, not a stale or invented sentence.
  assert.ok(["active", "completed", "paused"].includes(row.status), `unexpected state ${row.status}`);
  // The status sentence is `Goal complete:` for a completed goal (not
  // "completed"), so the recap is compared by state, not by wording.
  const HEAD = { active: "Goal active:", completed: "Goal complete:", paused: "Goal paused:", impossible: "Goal judged impossible:" };
  assert.match(res.stdout, new RegExp(HEAD[row.status].replace(/[:]/g, "[:]")), res.stdout);
  assert.match(res.stdout, /checks: \d+/, res.stdout);
  assert.match(res.stdout, /scope added later: \d+ amendment/, res.stdout);
  if (row.status === "completed") {
    assert.match(res.stdout, /Goal complete:/, res.stdout);
    assert.match(res.stdout, /107 passed/, "the recap lost the completion reason");
  }
  if (row.status === "active") assert.match(res.stdout, /not yet complete|last check:|not judged last turn:/, res.stdout);
  if (row.status === "paused") assert.match(res.stdout, /Goal paused:/, res.stdout);
  assert.ok(Array.isArray(row.checks) && row.checks.length > 0, "no checks recorded");
  assert.ok(Array.isArray(row.amendments) && row.amendments.length >= 2, `amendments=${JSON.stringify(row.amendments)}`);
  assert.equal(row.status === "completed", /107 passed/.test(String(row.completedReason || "")), "a completed goal lost its reason");
});

await cell("R2 status on a paused goal names the pause and its reason", async () => {
  const sb = useSandbox(makeSandbox(box, "r2"));
  const chat = chatId("c", "9090");
  g.startGoal(chat, "a goal the judge gave up on", { global: true, bound: chat });
  for (let i = 0; i < 3; i += 1) g.recordFailure(chat, "judge answer is not a verdict: sorry");
  const res = goalCli(["status", chat], { env: sb.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Goal paused:/, res.stdout);
  assert.match(res.stdout, /evaluation failed/, res.stdout);
  const list = goalCli(["list"], { env: sb.env });
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /paused/);
});

await cell("R3 status never crashes on any state the soak can leave behind", async () => {
  const sb = useSandbox(makeSandbox(box, "r3"));
  const states = {
    "00000000-0000-4000-8000-000000000000.json": "{}",
    "11111111-0000-4000-8000-000000000000.json": '{"status":"active","condition":"cut off mid',
    "22222222-0000-4000-8000-000000000000.json": "null",
    "33333333-0000-4000-8000-000000000000.json": JSON.stringify({ status: "active", condition: "c", checks: "nope", amendments: "nope", turnsEvaluated: "x", tokensSpent: "y", noProgressCount: "z" }),
    "44444444-0000-4000-8000-000000000000.json": JSON.stringify({ status: "active", condition: "c", checks: [null, null], amendments: [null], lastReason: null }),
    "55555555-0000-4000-8000-000000000000.json": JSON.stringify({ status: "hibernating", condition: "c" }),
    "66666666-0000-4000-8000-000000000000.json": "[]",
    "77777777-0000-4000-8000-000000000000.json": JSON.stringify({ status: "paused", condition: "c", checks: [{ met: false }], amendments: [{ text: null }] }),
  };
  for (const [name, body] of Object.entries(states)) fs.writeFileSync(path.join(sb.goals, name), body, "utf8");
  for (const name of Object.keys(states)) {
    const id = name.replace(/\.json$/, "");
    const res = goalCli(["status", id], { env: sb.env });
    assert.equal(res.code, 0, `status ${name} exited ${res.code}: ${res.stderr}`);
    assert.ok(res.stdout.length > 0, `status ${name} printed nothing`);
  }
  const all = goalCli(["list"], { env: sb.env });
  assert.equal(all.code, 0, `list exited ${all.code}: ${all.stderr}`);
  const pending = goalCli(["status", "pending"], { env: sb.env });
  assert.equal(pending.code, 0, `status pending exited ${pending.code}: ${pending.stderr}`);
  const judge = fixedJudge(sb, { met: false, reason: "not met" });
  const res = await deliver(stopPayload({ chat: "33333333-0000-4000-8000-000000000000", generation: "gen-r3-1", roots: [WS] }), { env: sb.env, judge });
  assert.equal(res.code, 0, res.stderr);
  assert.ok(res.json, `hook printed no JSON over a corrupt goal: ${res.stdout}`);
});

await cell("R4 the recap is identical by chat id and by `pending`", async () => {
  const sb = useSandbox(makeSandbox(box, "r4"));
  const chat = chatId("d", "9898");
  g.startGoal(chat, "recap equality", { global: true, bound: chat });
  g.recordVerdict(chat, { met: false, reason: "one check" });
  const byChat = goalCli(["--json", "status", chat], { env: sb.env });
  const byPending = goalCli(["--json", "status", "pending"], { env: { ...sb.env, CURSOR_CONVERSATION_ID: chat } });
  assert.equal(byChat.code, 0, byChat.stderr);
  assert.equal(byPending.code, 0, byPending.stderr);
  assert.deepEqual(JSON.parse(byPending.stdout), JSON.parse(byChat.stdout), "`pending` and the chat id disagree about the same goal");
});

await cell("R5 the recap survives a goal record with every field stripped", async () => {
  const sb = useSandbox(makeSandbox(box, "r5"));
  const chat = chatId("e", "6767");
  g.startGoal(chat, "minimal record", { global: true, bound: chat });
  const file = path.join(sb.goals, `${chat}.json`);
  fs.writeFileSync(file, JSON.stringify({ status: "active", condition: "only two fields" }), "utf8");
  const res = goalCli(["status", chat], { env: sb.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Goal active: only two fields/, res.stdout);
  const json = JSON.parse(goalCli(["--json", "status", chat], { env: sb.env }).stdout);
  assert.equal(json.condition, "only two fields");
});

await cell("R6 an active goal whose last stop was skipped says why it went quiet", async () => {
  // The recap is the only place that explains silence. An active goal that
  // skipped its last stop (the hourly cap, a foreign project, an aborted turn)
  // must name the reason, not just show the previous judgement.
  const sb = useSandbox(makeSandbox(box, "r6"));
  const chat = chatId("a", "3434");
  g.startGoal(chat, "a goal that hit its cap", { global: true, bound: chat, workspace: WS });
  g.recordSkip(chat, "120 prompts in the last hour");
  const res = goalCli(["status", chat], { env: sb.env });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Goal active:/, res.stdout);
  assert.match(res.stdout, /not judged last turn: 120 prompts in the last hour/, res.stdout);
  // A judgement clears the skip, and the recap stops claiming it.
  g.recordVerdict(chat, { met: false, reason: "one check, real evidence" });
  const after = goalCli(["status", chat], { env: sb.env });
  assert.equal(after.code, 0, after.stderr);
  assert.ok(!/not judged last turn/.test(after.stdout), `a stale skip outlived the judgement: ${after.stdout}`);
  assert.match(after.stdout, /last check: one check, real evidence/, after.stdout);
});

// ============================================================================
// the matrix
// ============================================================================
const failed = cells.filter((c) => !c.ok);
console.log(`\n=== scenario matrix (${cells.length} cells: ${cells.length - failed.length} pass, ${failed.length} fail) ===`);
for (const c of cells) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}`);
if (timing.soakGrowth) {
  const { growth, per100, turns } = timing.soakGrowth;
  console.log(`\nmeasured growth: ${(growth / 1024).toFixed(1)} KB / ${turns} turns = ${(per100 / 1024).toFixed(1)} KB per 100 turns`);
}
if (timing.m1) console.log(`10 simultaneous goal chats: ${timing.m1}ms   (Cursor stop-hook timeout 300000ms)`);
if (timing.m2) console.log(`10 simultaneous goal-less chats: ${timing.m2}ms`);
console.log(`wall time: ${((Date.now() - STARTED) / 1000).toFixed(1)}s   sandbox: ${box}`);
console.log(`goal chaos: ${cells.length - failed.length}/${cells.length} passed`);
if (!failed.length) {
  try { fs.rmSync(box, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
}
process.exitCode = failed.length ? 1 : 0;
