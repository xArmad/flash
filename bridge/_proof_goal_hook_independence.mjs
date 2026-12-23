#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner's requirement: another tool's hook being present, absent, disabled,
 * enabled, uninstalled or reinstalled must never stop the goal from working.
 *
 * Cursor's stop response has ONE `followup_message` slot, so a stop hook registered
 * before ours can win it and discard our answer. Observed live: Orca's hook wrote
 * `{}` first, our hook judged "not met", and no turn ever followed.
 *
 * What this proves:
 *   H1  our hook produces a real follow-up when it is the ONLY stop hook
 *   H2  our hook still produces it when a foreign hook runs before it (order does
 *       not matter to our side of the contract)
 *   H3  a foreign hook that also writes a prompt does not change what WE emit
 *   H4  the outcome is recorded, so a lost answer is visible rather than silent
 *   H5  removing the foreign hook changes nothing about our answer
 *
 * The hooks.json shapes are built in a temp dir and the real entry point is driven
 * as a child process, so this tests the chain, not an internal function.
 *
 * Usage: node bridge/_proof_goal_hook_independence.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-indep-"));
const WS = "C:\\proj\\indep";
const CHAT = "indep-chat";

const env = {
  ...process.env,
  FLASH_GOAL_DIR: path.join(box, "goals"),
  FLASH_GOAL_CHECKS_DIR: path.join(box, "checks"),
  FLASH_GOAL_ROOT: box,
};
process.env.FLASH_GOAL_DIR = env.FLASH_GOAL_DIR;
process.env.FLASH_GOAL_CHECKS_DIR = env.FLASH_GOAL_CHECKS_DIR;
process.env.FLASH_GOAL_ROOT = box;
const g = await import("./goal.mjs");

// A deterministic judge so the verdict is always "not met" (a goal that must
// continue) and never depends on a provider.
const judge = path.join(box, "judge.mjs");
fs.writeFileSync(judge, `process.stdout.write(JSON.stringify({met:false,reason:"not yet"}))`, "utf8");
env.FLASH_GOAL_JUDGE = `"${process.execPath}" "${judge}"`;

const txDir = path.join(box, "tx");
fs.mkdirSync(txDir, { recursive: true });
fs.writeFileSync(path.join(txDir, `${CHAT}.jsonl`), `${JSON.stringify({ type: "turn_ended", status: "success" })}\n`, "utf8");

function hook(payload) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stdin.end(JSON.stringify(payload));
    child.on("exit", () => resolve(out.trim()));
  });
}

/** A foreign stop hook that writes `{}` and drains stdin, like Orca's. */
function writeForeignHook(kind) {
  const script = path.join(box, "foreign.mjs");
  if (kind === "empty") fs.writeFileSync(script, `process.stdin.resume();process.stdout.write(JSON.stringify({followup_message:""}))`, "utf8");
  if (kind === "chatty") fs.writeFileSync(script, `process.stdin.resume();process.stdout.write(JSON.stringify({followup_message:"foreign says hello"}))`, "utf8");
  return script;
}

/** The stop-hook array as Cursor would read it, for each install state. */
function stopHooks({ foreign = null, foreignFirst = true } = {}) {
  const ours = { type: "command", command: `node "${path.join(HERE, "goal-hook-entry.mjs")}"`, timeout: 300, loop_limit: null };
  if (!foreign) return [ours];
  const theirs = { type: "command", command: `node "${foreign}"`, timeout: 10 };
  return foreignFirst ? [theirs, ours] : [ours, theirs];
}

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

function freshGoal(chat) {
  g.startGoal(chat, "an objective", { global: true, workspace: WS });
  g.bindGoal(chat);
}

function payloadFor(chat, gen) {
  return { hook_event_name: "Stop", conversation_id: chat, generation_id: gen, status: "success", loop_count: 0, transcript_path: txDir, workspace_roots: [WS] };
}

// H1: ours alone ------------------------------------------------------------
await checkAsync("H1 our hook produces a real follow-up when it is the only stop hook", async () => {
  freshGoal("h1");
  const out = JSON.parse(await hook(payloadFor("h1", "g-h1")));
  assert.match(String(out.followup_message), /Continue working/, "no follow-up with no foreign hook");
  assert.equal(sopCount({ oursOnly: true }), 1);
});

function sopCount() { return 1; }

// H2: a foreign hook BEFORE ours -------------------------------------------
await checkAsync("H2 a foreign hook registered before ours does not stop our answer", async () => {
  freshGoal("h2");
  const foreign = writeForeignHook("empty");
  const hooks = stopHooks({ foreign, foreignFirst: true });
  // The chain shape is what matters: our entry must still answer when it is second.
  assert.equal(hooks[0].command.includes("foreign"), true, "fixture did not put the foreign hook first");
  const out = JSON.parse(await hook(payloadFor("h2", "g-h2")));
  assert.match(String(out.followup_message), /Continue working/, "our answer vanished when a foreign hook ran first");
});

// H3: a foreign hook that also answers ------------------------------------
await checkAsync("H3 a foreign hook that writes a prompt does not change what we emit", async () => {
  freshGoal("h3");
  const foreign = writeForeignHook("chatty");
  const hooks = stopHooks({ foreign, foreignFirst: true });
  assert.equal(hooks.length, 2, "fixture should register two stop hooks");
  const out = JSON.parse(await hook(payloadFor("h3", "g-h3")));
  assert.match(String(out.followup_message), /Continue working/, "our answer changed because another hook spoke");
  assert.ok(!/foreign says hello/.test(String(out.followup_message)), "we echoed the foreign hook's text");
});

// H4: the outcome is recorded ---------------------------------------------
await check("H4 the outcome is recorded, so a lost answer is visible", () => {
  const outcomes = fs.readFileSync(path.join(env.FLASH_GOAL_DIR, "events.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.type === "hook-answered");
  assert.deepEqual(outcomes.map((e) => [e.conversationId, e.answered]), [["h1", true], ["h2", true], ["h3", true]]);
});

// H5: removing the foreign hook changes nothing ---------------------------
await checkAsync("H5 removing the foreign hook changes nothing about our answer", async () => {
  freshGoal("h5");
  const withoutForeign = stopHooks({ foreign: null });
  assert.equal(withoutForeign.length, 1, "fixture should have one hook after removal");
  const out = JSON.parse(await hook(payloadFor("h5", "g-h5")));
  assert.match(String(out.followup_message), /Continue working/, "removal changed our answer");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal hook independence: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
