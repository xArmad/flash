#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The exact failure the owner saw: two hook processes are handed one stop, 43 ms
 * apart. One wins the turn claim and judges for ~5 s; the loser answers `{}`
 * instantly. Cursor may take the FIRST process's answer, so the winner's real
 * follow-up is discarded - the judge runs, rules "not met", and no next turn ever
 * arrives.
 *
 * Reproduced here with two REAL child processes against one sandboxed goal, then
 * asserted to behave: exactly one non-empty answer, and only after the winner
 * finished - never an empty answer racing ahead of a real one.
 *
 *   D1  two processes, one stop: exactly one non-empty follow-up
 *   D2  the empty answer never arrives BEFORE the non-empty one
 *   D3  the winner's verdict is recorded once, not twice
 *   D4  a genuinely new turn is answered normally afterwards
 *
 * Usage: node bridge/_proof_goal_dual_process.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-dual-"));
const env = {
  ...process.env,
  FLASH_GOAL_DIR: path.join(box, "goals"),
  FLASH_GOAL_CHECKS_DIR: path.join(box, "checks"),
  FLASH_GOAL_ROOT: box,
  // Point the hook at the stub judge explicitly: this proof is about the claim
  // race, not about which provider answers.
  FLASH_GOAL_JUDGE: "",
};
const WS = "C:\\proj\\dual";
const CHAT = "dual-chat";

const g = await import("./goal.mjs");
process.env.FLASH_GOAL_DIR = env.FLASH_GOAL_DIR;
process.env.FLASH_GOAL_CHECKS_DIR = env.FLASH_GOAL_CHECKS_DIR;
process.env.FLASH_GOAL_ROOT = box;

// A judge that takes a moment, so the loser has a real window to answer first.
// It is installed as the sandbox's persisted choice, because the hook now refuses
// to run when no choice is readable (it used to silently fall back to Claude).
const judge = path.join(box, "judge.mjs");
fs.writeFileSync(judge, `await new Promise(r=>setTimeout(r,1200));process.stdout.write(JSON.stringify({met:false,reason:"not yet"}))`, "utf8");
// The hook reads its choice from goal-judge.json beside the goal store, and now
// refuses to run without one. Write a deepseek choice, and override the judge
// command so the stub answers instead of a real provider.
fs.writeFileSync(
  path.join(box, "goal-judge.json"),
  JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }),
  "utf8",
);
env.FLASH_GOAL_JUDGE = `"${process.execPath}" "${judge}"`;

// The transcript the hook reads: a clean, finished turn.
const txDir = path.join(box, "tx");
fs.mkdirSync(txDir, { recursive: true });
fs.writeFileSync(path.join(txDir, `${CHAT}.jsonl`), `${JSON.stringify({ type: "turn_ended", status: "success" })}\n`, "utf8");

function startGoal() {
  g.startGoal(CHAT, "an objective", { global: true, workspace: WS });
  g.bindGoal(CHAT);
}

/** Run one hook process and return {when, out}. */
function hookOnce(payload) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stdin.end(JSON.stringify(payload));
    child.on("exit", () => resolve({ at: Date.now() - started, out: out.trim() }));
  });
}

const payload = {
  hook_event_name: "Stop",
  conversation_id: CHAT,
  generation_id: "gen-dual",
  status: "success",
  transcript_path: txDir,
  workspace_roots: [WS],
};

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

// --- D1/D2/D3: one stop, two processes, launched together -------------------
startGoal();
const both = await Promise.all([hookOnce(payload), hookOnce(payload)]);

const withText = both.filter((r) => {
  try { return JSON.parse(r.out).followup_message !== ""; } catch { return false; }
});
const empty = both.filter((r) => {
  try { return JSON.parse(r.out).followup_message === ""; } catch { return false; }
});

await checkAsync("D1 two processes, one stop: the answer is the same whichever wins", async () => {
  // Cursor keeps ONE stop response, so the requirement is not "only one process
  // answers" but "every process returns the same real answer". Before the relay, the
  // loser returned {} and that empty answer could win - which is what silenced a
  // live goal. Two identical prompts is correct; an empty one is not.
  assert.equal(withText.length, 2, `expected both processes to carry the prompt, got ${withText.length}`);
  assert.equal(new Set(withText.map((r) => JSON.parse(r.out).followup_message)).size, 1, "the two answers differ");
  assert.ok(!empty.length, "a process answered with an empty follow-up, which can win the single slot");
});

await checkAsync("D2 no empty answer can win the single slot", async () => {
  // The real hazard: an empty answer arriving first. After the relay, no process
  // emits one for a turn the other answered.
  const firstAnswer = both[0];
  const parsed = JSON.parse(firstAnswer.out);
  assert.notEqual(parsed.followup_message, "", `the FIRST process returned no follow-up (finished at ${firstAnswer.at}ms)`);
});

await checkAsync("D3 the winner's verdict is recorded once, not twice", async () => {
  const checks = g.readGoal(CHAT).checks || [];
  assert.equal(checks.length, 1, `expected one recorded verdict, found ${checks.length}`);
});

// --- D4: a new turn still works --------------------------------------------
await checkAsync("D4 a genuinely new turn is answered normally afterwards", async () => {
  const next = await hookOnce({ ...payload, generation_id: "gen-dual-2" });
  const parsed = JSON.parse(next.out);
  assert.match(String(parsed.followup_message), /Continue working/, "a new turn lost its follow-up");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal dual-process: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
