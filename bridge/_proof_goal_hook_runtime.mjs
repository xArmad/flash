#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The hook runtime's own failure modes, each one reproduced before it was fixed.
 * A "red" line in this file's history means the old code did the wrong thing.
 *
 *   A1  one stop handed to two hook processes answers ONCE, not twice
 *   A2  a chat whose payload has only session_id is judged on every turn
 *   A3  statuses Cursor spells differently (aborted_by_user, error_partial) are
 *       not "ok": no prompt into a stopped turn, no verdict on a broken one
 *   A4  one continuous run is bounded, whatever loop_count the client sends
 *   A5  the judge sees the assistant's words for content-as-object rows, and a
 *       tool_result that is a list of blocks is text, not JSON
 *   A6  a BOM / CRLF transcript reads, and the newest turn_ended is found even
 *       when it is more than a few rows back
 *   A7  a transcript directory holding several chats resolves to THIS chat, in
 *       the reader and the stop detector alike
 *   A8  a turn whose only rows are markers does not take one of the judged slots
 *   A9  the judge is never handed the user's brand-new prompt from `messages`
 *  A10  the waiting guard reads the NEWEST turn only, and knows the report-back
 *       and fan-out wordings
 *  A11  the shim never hangs on an unopened stdin and prints exactly one object
 *  A12  the judge config is read inside the sandbox, not the live state folder
 *
 * Usage: node bridge/_proof_goal_hook_runtime.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answered, fakeClaudeModels, fakeEngine, runNode } from "./_fake_engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-hook-runtime-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

let judgeSeq = 0;
function judge(json, { delay = 0 } = {}) {
  judgeSeq += 1;
  const file = path.join(box, `judge-${judgeSeq}.mjs`);
  const body = delay
    ? `setTimeout(()=>process.stdout.write(${JSON.stringify(json)}),${delay});`
    : `process.stdout.write(${JSON.stringify(json)});`;
  fs.writeFileSync(file, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{${body}});\n`, "utf8");
  return [process.execPath, file];
}

const ws = ["C:\\Users\\armad\\Documents\\Secondman"];
const notMet = '{"met":false,"reason":"not yet"}';

/** One stop delivered by its own process, as Cursor delivers it. */
function deliver(payload, judgeCmd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], {
      env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_JUDGE: judgeCmd.join(" ") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("exit", (code) => resolve({ code, stdout: stdout.trim(), stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

await check("A1 two processes handed one stop advance the goal once", async () => {
  const chat = "aaaa1111-2222-3333-4444-555555555555";
  g.startGoal(chat, "an objective", { global: true, bound: chat });
  const j = judge(notMet, { delay: 400 });
  const payload = { hook_event_name: "stop", conversation_id: chat, generation_id: "gen-dup-1", status: "completed", loop_count: 0, workspace_roots: ws };
  const [a, b] = await Promise.all([deliver(payload, j), deliver(payload, j)]);
  const messages = [a, b].map((r) => JSON.parse(r.stdout).followup_message).filter(Boolean);
  // Both processes return the same prompt ON PURPOSE: Cursor keeps one stop
  // response, so an empty one winning is what silenced a live goal. What must never
  // happen is the TURN being processed twice - one verdict, one advance.
  assert.equal(g.readGoal(chat).turnsEvaluated, 1, "the turn was judged twice");
  assert.ok(messages.length >= 1, "no process returned a prompt");
  if (messages.length > 1) {
    assert.equal(new Set(messages).size, 1, `two different prompts were produced: ${messages.map((m) => m.slice(0, 40)).join(" | ")}`);
  }
});

await check("A2 session_id alone does not silence later turns", async () => {
  const chat = "bbbb1111-2222-3333-4444-555555555555";
  g.startGoal(chat, "another objective", { global: true, bound: chat });
  const j = judge(notMet);
  let injected = 0;
  for (const [i, transcript] of ["turn one", "turn two", "turn three"].entries()) {
    const out = h.runOnce({ conversationId: chat, payload: { status: "success", session_id: "sess-repeats", transcript, loop_count: i }, judgeCmd: j });
    if (out.followup_message) injected += 1;
  }
  assert.equal(injected, 3, `only ${injected}/3 turns were answered (session_id is not a turn id)`);
});

await check("A3 an unfamiliar aborted or error status is never judged", async () => {
  const chat = "cccc1111-2222-3333-4444-555555555555";
  g.startGoal(chat, "a third objective", { global: true, bound: chat });
  const j = judge(notMet);
  const after = (status) => h.runOnce({ conversationId: chat, payload: { status, transcript: "cut off mid sentence" }, judgeCmd: j }).followup_message;
  for (const status of ["aborted_by_user", "user_cancelled"]) assert.equal(after(status), "", `it injected after a "${status}" turn`);
  for (const status of ["error_partial", "generation_failed", "TIMEOUT"]) assert.match(after(status), /ended with an error/, status);
  assert.equal(g.readGoal(chat).turnsEvaluated, 0, "a turn that did not finish was judged");
  assert.equal(h.turnStateOf({ status: "error_partial" }), "error");
  assert.equal(h.turnStateOf({ status: "aborted_by_user" }), "aborted");
  // The good spellings still pass, so nothing is over-blocked.
  assert.equal(h.turnStateOf({ status: "completed" }), "ok");
});

await check("A4 a run cannot inject without end", async () => {
  const chat = "dddd1111-2222-3333-4444-555555555555";
  g.startGoal(chat, "a bounded objective", { global: true, bound: chat });
  const j = judge(notMet);
  assert.ok(Number.isFinite(h.MAX_FOLLOWUPS_PER_HOUR) && h.MAX_FOLLOWUPS_PER_HOUR > 0, "the cap is not a finite number");
  // Fill the rolling hour with exactly the cap, as a runaway run would have.
  const ledger = path.join(process.env.FLASH_GOAL_DIR, ".hook", "injected.log");
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const now = Date.now();
  const rows = Array.from({ length: h.MAX_FOLLOWUPS_PER_HOUR }, () => `${now - 60_000}\t${chat}`);
  // One stale entry (over an hour old) must NOT count.
  rows.push(`${now - 2 * 3600_000}\t${chat}`);
  fs.writeFileSync(ledger, `${rows.join("\n")}\n`, "utf8");
  assert.equal(h.injectionsLastHour(chat), h.MAX_FOLLOWUPS_PER_HOUR, "the hour window miscounts");
  // A brand-new turn at the cap is refused, and says why.
  const out = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "one more turn", loop_count: 0, generation_id: "gen-cap-final" }, judgeCmd: j });
  assert.match(out.followup_message, /^Goal paused:[\s\S]*prompts in the last hour/);
  assert.equal(g.readGoal(chat).status, "paused", "the cap did not stop the run");
  // Below the cap, the same turn is answered (the cap does not block a real goal).
  fs.writeFileSync(ledger, `${now - 60_000}\t${chat}\n`, "utf8");
  g.clearGoal(chat);
  g.startGoal(chat, "a bounded objective", { global: true, bound: chat });
  const ok = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: "a normal turn", loop_count: 0, generation_id: "gen-cap-ok" }, judgeCmd: j });
  assert.match(ok.followup_message, /Continue working/, "a goal below the cap lost its prompt");
});

await check("A5 content-as-object and list tool results reach the judge", async () => {
  assert.match(h.recordText({ role: "assistant", content: { type: "text", text: "SINGLE-OBJECT-TEXT" } }), /SINGLE-OBJECT-TEXT/);
  const tool = h.recordText({ role: "assistant", message: { content: [{ type: "tool_result", content: [{ type: "text", text: "88 passed" }] }] } });
  assert.match(tool, /88 passed/, `tool result lost: ${tool}`);
  assert.ok(!/\{"type":"text"/.test(tool), "the tool result is raw JSON, not text");
});

await check("A6 BOM, CRLF and a marker far back in the file", async () => {
  const f = path.join(box, "bom.jsonl");
  fs.writeFileSync(f, "\uFEFF" + [
    { role: "user", message: { content: [{ type: "text", text: "do the work" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "BOM-CRLF-WORK" }] } },
    { type: "turn_ended", status: "success" },
  ].map((r) => JSON.stringify(r)).join("\r\n") + "\r\n", "utf8");
  assert.match(h.turnTextFrom({ transcript_path: f }), /BOM-CRLF-WORK/);
  // The newest marker 60 rows back is still the turn's status.
  const deep = path.join(box, "deep.jsonl");
  const rows = [{ type: "turn_ended", status: "error", error: "User aborted request" }];
  for (let i = 0; i < 60; i += 1) rows.push({ role: "assistant", message: { content: [{ type: "text", text: `row ${i}` }] } });
  fs.writeFileSync(deep, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.ok(h.detectUserStop({ transcript_path: deep }), "a stop 60 rows back was missed");
});

await check("A7 a multi-chat transcript folder resolves to this chat", async () => {
  const conv = "eeee1111-2222-3333-4444-555555555555";
  const dir = path.join(box, "multi");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "aaaa0000-0000-0000-0000-000000000000.jsonl"), `${JSON.stringify({ type: "turn_ended", status: "error", error: "User aborted request" })}\n`);
  fs.writeFileSync(path.join(dir, `${conv}.jsonl`), `${JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "MY CHAT WORK" }] } })}\n${JSON.stringify({ type: "turn_ended", status: "success" })}\n`);
  // The id may arrive as any of its shapes; all must find this chat, not "aaaa…".
  for (const idKey of ["conversation_id", "conversationId", "conversation"]) {
    const payload = { transcript_path: dir, [idKey]: idKey === "conversation" ? { id: conv } : conv };
    assert.equal(h.detectUserStop(payload), "", `${idKey} read the wrong file`);
    assert.match(h.turnTextFrom(payload), /MY CHAT WORK/, `${idKey} read the wrong file`);
  }
});

await check("A8 a marker-only turn does not steal a judged slot", async () => {
  const f = path.join(box, "double.jsonl");
  fs.writeFileSync(f, [
    { role: "user", message: { content: [{ type: "text", text: "do work" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "REAL-WORK-TEXT" }] } },
    { type: "turn_ended", status: "error" },
    { type: "turn_ended", status: "error" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.match(h.turnsFromTranscript(f, { turns: 1 }), /REAL-WORK-TEXT/, "the empty marker turn took the only slot");
});

await check("A9 the judge is never handed the user's newest prompt", async () => {
  const text = h.turnTextFrom({ messages: [
    { role: "assistant", message: { content: [{ type: "text", text: "FINISHED-ASSISTANT-TURN" }] } },
    { role: "user", message: { content: [{ type: "text", text: "BRAND-NEW-USER-PROMPT" }] } },
  ] });
  assert.match(text, /FINISHED-ASSISTANT-TURN/);
  assert.ok(!/BRAND-NEW-USER-PROMPT/.test(text), "the user's new prompt was judged as the turn");
  // A one-row messages array is still read rather than dropped.
  assert.match(h.turnTextFrom({ messages: [{ role: "user", content: "only row" }] }), /only row/);
});

await check("A10 waiting is read from the newest turn, and knows report-back", async () => {
  for (const phrase of [
    "The subagents will report back when they finish.",
    "Two workers will report back shortly.",
    "I kicked off the fan-out; they will notify me.",
    "Once the fan-out lands I will continue checking results.",
  ]) assert.ok(h.waitingForBackground(phrase), `not recognised: ${phrase}`);
  for (const phrase of ["still working", "I am still working through the failures", "I made progress on the parser."]) {
    assert.equal(h.waitingForBackground(phrase), "", `false positive: ${phrase}`);
  }
  // An OLDER turn's "still running" must not silence the newest, finished turn.
  const older = "=== turn (success) ===\nThe build is still running.\n\n=== turn (success) ===\nAll done, tests green.";
  assert.equal(h.waitingForBackground(h.newestTurnText(older)), "", "an older turn's waiting silenced the newest one");
  assert.match(h.newestTurnText(older), /All done, tests green/);
});

await check("A11 the shim never hangs and prints one object", async () => {
  const chat = "ffff1111-2222-3333-4444-555555555555";
  g.startGoal(chat, "a shim objective", { global: true, bound: chat });
  const preload = path.join(box, "tty-preload.mjs");
  fs.writeFileSync(preload, 'Object.defineProperty(process.stdin, "isTTY", { value: true });\n');
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", `file:///${preload.replace(/\\/g, "/")}`, path.join(HERE, "goal-hook-entry.mjs")], {
      env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_JUDGE: judge(notMet).join(" ") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    const timer = setTimeout(() => { child.kill(); resolve("TIMEOUT"); }, 6000);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stdout: stdout.trim() }); });
    // Deliberately never end stdin: a TTY has nothing to end.
  });
  assert.notEqual(out, "TIMEOUT", "the hook hung on an unopened stdin");
  const parsed = JSON.parse(out.stdout);
  assert.equal(out.code, 0);
  assert.deepEqual(Object.keys(parsed), ["followup_message"]);
});

await check("A12 the judge chosen beside the goals is the one that is asked", async () => {
  const chat = "abcd1111-2222-3333-4444-555555555555";
  g.startGoal(chat, "an objective", { global: true, bound: chat });
  fs.writeFileSync(path.join(box, "goal-judge.json"), JSON.stringify({ judge: "deepseek", model: "proof-model", effort: "low" }));
  const engine = await fakeEngine(({ res }) => answered(res, notMet));
  try {
    await runNode(["--no-warnings", path.join(HERE, "goal-hook-entry.mjs")], {
      env: { ...engine.env, FLASH_GOAL_JUDGE: "", USERPROFILE: box, HOME: box, FLASH_CLAUDE_MODELS_SNAPSHOT: fakeClaudeModels([], { "proof-model": ["low"] }) },
      input: JSON.stringify({ conversation_id: chat, status: "success", generation_id: "gen-a12", transcript: "work" }),
    });
    assert.deepEqual([engine.asks[0]?.body.model, engine.asks[0]?.body.effort], ["proof-model", "low"]);
  } finally {
    await engine.close();
  }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal hook runtime: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
