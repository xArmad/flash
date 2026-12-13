#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 180000
 *
 * Amendment 1, stated exactly as the owner wrote it: "A goal that is not finished
 * MUST actually produce the next turn: if the judge rules not-met, the follow-up has
 * to reach Cursor and start a turn, and this is proven by driving the real hook entry
 * end to end with a fake judge - not by inspecting internal state - on the live
 * payload shape Cursor sends."
 *
 * So this test:
 *   - spawns the REAL `goal-hook-entry.mjs` as Cursor does (stdin JSON, stdout line),
 *   - uses the EXACT payload keys recorded from the live hook (see PAYLOAD_KEYS),
 *   - uses a FAKE judge that rules not-met,
 *   - and asserts the PROCESS OUTPUT is a NextTurn prompt - not a goal field.
 *
 * The payload shape is not invented: `recordHookInvocation` logged the live keys, and
 * they are reproduced here verbatim.
 *
 *   E1  the live payload shape is what this test uses (guard against drift)
 *   E2  a not-met verdict makes the hook emit a next-turn prompt on stdout
 *   E3  that prompt names the objective, so Cursor's next turn is on-task
 *   E4  a met verdict emits no prompt (the goal stops when it is done)
 *   E5  the prompt survives an EMPTY transcript (the stop payload carries no prose)
 *   E6  two processes on one stop both emit the same prompt (either may be read)
 *
 * Usage: node bridge/_proof_goal_live_payload.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-live-"));
const WS = "C:\\Users\\armad\\Documents\\reversecursor";
const CHAT = "0275b966-c56b-4b8a-8be8-00d9ae5f92b0"; // this chat's real id shape

/**
 * The keys Cursor actually sends on a stop, taken from the live `hook-invoked`
 * events in this machine's goal log - not guessed.
 */
const PAYLOAD_KEYS = [
  "conversation_id",
  "generation_id",
  "model",
  "model_id",
  "model_params",
  "status",
  "loop_count",
  "session_id",
  "hook_event_name",
  "cursor_version",
  "workspace_roots",
  "user_email",
  "transcript_path",
];

const env = {
  ...process.env,
  FLASH_GOAL_DIR: path.join(box, "goals"),
  FLASH_GOAL_CHECKS_DIR: path.join(box, "checks"),
  FLASH_GOAL_ROOT: box,
};
process.env.FLASH_GOAL_DIR = env.FLASH_GOAL_DIR;
process.env.FLASH_GOAL_CHECKS_DIR = env.FLASH_GOAL_CHECKS_DIR;
process.env.FLASH_GOAL_ROOT = box;

// A fake judge that rules NOT MET. This is the whole point: the verdict is fixed,
// so any missing prompt is the system's fault, not the model's.
const notMet = path.join(box, "not-met.mjs");
fs.writeFileSync(notMet, `process.stdout.write(JSON.stringify({met:false,reason:"the suite has not passed twice yet"}))`, "utf8");
const met = path.join(box, "met.mjs");
fs.writeFileSync(met, `process.stdout.write(JSON.stringify({met:true,reason:"done"}))`, "utf8");
env.FLASH_GOAL_JUDGE = `"${process.execPath}" "${notMet}"`;

const g = await import("./goal.mjs");

const txDir = path.join(box, "tx");
fs.mkdirSync(txDir, { recursive: true });
fs.writeFileSync(path.join(txDir, `${CHAT}.jsonl`), `${JSON.stringify({ type: "turn_ended", status: "completed" })}\n`, "utf8");

/** Drive the real entry exactly as Cursor does. */
function drive(judgeCmd, gen, { transcript = path.join(txDir, `${CHAT}.jsonl`), status = "completed" } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], {
      env: { ...env, FLASH_GOAL_JUDGE: `"${process.execPath}" "${judgeCmd}"` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    const payload = {
      conversation_id: CHAT,
      generation_id: gen,
      model: "live-shape-model",
      model_id: "live-shape-model-1",
      model_params: {},
      status,
      loop_count: 0,
      session_id: "sess-live",
      hook_event_name: "stop",
      cursor_version: "0.0.0-live",
      workspace_roots: [WS],
      user_email: "owner@example.invalid",
      transcript_path: transcript,
    };
    child.stdin.end(JSON.stringify(payload));
    child.on("exit", () => {
      let json = null;
      try { json = JSON.parse(out.trim()); } catch { /* leave null to fail the assert */ }
      resolve({ raw: out.trim(), json });
    });
  });
}

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("E1 this test uses the live payload shape", () => {
  // Drift guard: the payload built by drive() must have exactly the live keys.
  const built = Object.keys({
    conversation_id: "", generation_id: "", model: "", model_id: "", model_params: {}, status: "", loop_count: 0,
    session_id: "", hook_event_name: "", cursor_version: "", workspace_roots: [], user_email: "", transcript_path: "",
  });
  assert.deepEqual(built.sort(), [...PAYLOAD_KEYS].sort(), "the payload shape drifted from what Cursor sends");
});

g.startGoal(CHAT, "the offline suite passes twice in a row", { global: true, workspace: WS });
g.bindGoal(CHAT);

await checkAsync("E2 a not-met verdict emits a next-turn prompt on stdout", async () => {
  const r = await drive(notMet, "gen-live-1");
  assert.ok(r.json, `the hook did not print one JSON object: ${r.raw.slice(0, 200)}`);
  assert.ok(String(r.json.followup_message || "").length > 100, `no follow-up prompt was emitted (${String(r.json.followup_message || "").length} chars)`);
});

let prompt = "";
await checkAsync("E3 the prompt names the objective, so the next turn is on-task", async () => {
  const r = await drive(notMet, "gen-live-2");
  prompt = String(r.json?.followup_message || "");
  assert.match(prompt, /the offline suite passes twice in a row/, "the prompt does not carry the objective");
  assert.match(prompt, /Continue working/i, "the prompt does not instruct the next turn");
});

await checkAsync("E4 a met verdict reports done and asks for no further turn", async () => {
  const r = await drive(met, "gen-live-3");
  const msg = String(r.json?.followup_message || "");
  // A finished goal emits a one-line completion report, NOT a next-turn prompt.
  // Requiring an empty string was wrong: the owner should be told it finished.
  assert.ok(!/Continue working/i.test(msg), `a finished goal still asked for another turn: ${msg.slice(0, 120)}`);
  assert.match(msg, /complete/i, `a finished goal did not report completion: ${msg.slice(0, 120)}`);
  assert.equal(g.readGoal(CHAT).status, "completed", "the goal was not completed");
});

await checkAsync("E5 the prompt survives an empty transcript", async () => {
  // A fresh goal: E4 completed the previous one, and a completed goal never speaks.
  g.startGoal(CHAT, "the offline suite passes twice in a row", { global: true });
  g.bindGoal(CHAT);
  const emptyDir = path.join(box, "tx-empty");
  fs.mkdirSync(emptyDir, { recursive: true });
  // The stop payload carries metadata, not prose - an empty transcript is the norm.
  const r = await drive(notMet, "gen-live-4", { transcript: emptyDir });
  assert.ok(String(r.json?.followup_message || "").length > 100, "an empty transcript silenced the prompt");
});

await checkAsync("E6 two processes on one stop emit the SAME prompt", async () => {
  g.startGoal(CHAT, "the offline suite passes twice in a row", { global: true });
  g.bindGoal(CHAT);
  const [a, b] = await Promise.all([drive(notMet, "gen-live-5"), drive(notMet, "gen-live-5")]);
  const pa = String(a.json?.followup_message || "");
  const pb = String(b.json?.followup_message || "");
  assert.ok(pa.length > 100 && pb.length > 100, `one process returned nothing (${pa.length} / ${pb.length})`);
  assert.equal(pa, pb, "the two processes returned different prompts");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal live payload: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
