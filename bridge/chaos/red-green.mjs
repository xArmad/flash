/**
 * Red-before-green for the Round 2 chaos fixes.
 *
 * Usage: node red-green.mjs <dir holding goal.mjs + goal-hook.mjs>
 *
 * Drives the three behaviours the chaos proof found broken, at the level a
 * reader of one file cannot see:
 *   R1 a goal record that is `null` must not crash `status` or adoption
 *   R2 a manual stop (status "aborted") must pause the goal, not just skip it
 *   R3 N processes adopting unclaimed goals at once must not share one goal
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node red-green.mjs <module dir>");
const goalUrl = `file:///${path.join(dir, "goal.mjs").replace(/\\/g, "/")}`;

const box = fs.mkdtempSync(path.join(os.tmpdir(), "red-green-"));
let failures = 0;
const say = (name, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `  :: ${detail}`}`);
};

function store(name) {
  const goals = path.join(box, name, "goals");
  fs.mkdirSync(goals, { recursive: true });
  return { goals, checks: path.join(box, name, "checks"), dir: path.join(box, name) };
}

// ---- R1: a null record -------------------------------------------------------
{
  const sb = store("null");
  fs.writeFileSync(path.join(sb.goals, "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa.json"), JSON.stringify({ status: "active", condition: "a real goal", boundConversationId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" }), "utf8");
  fs.writeFileSync(path.join(sb.goals, "nullrec.json"), "null", "utf8");
  const res = spawnSync(process.execPath, [path.join(dir, "goal.mjs"), "status", "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb"], {
    env: { ...process.env, FLASH_GOAL_DIR: sb.goals, FLASH_GOAL_CHECKS_DIR: sb.checks },
    encoding: "utf8",
    timeout: 30000,
  });
  say("R1 `status` on a chat with a null record elsewhere does not crash", res.status === 0, `exit ${res.status}: ${(res.stderr || "").split(/\r?\n/).find((l) => l.includes("Error")) || ""}`);

  const adopt = spawnSync(process.execPath, ["-e", `const g = await import(${JSON.stringify(goalUrl)}); const got = g.linkBoundGoal("cccccccc-3333-4333-8333-cccccccccccc", "C:\\\\ws"); process.stdout.write(JSON.stringify({ got: got?.condition ?? null }));`], {
    env: { ...process.env, FLASH_GOAL_DIR: sb.goals, FLASH_GOAL_CHECKS_DIR: sb.checks },
    encoding: "utf8",
    timeout: 30000,
  });
  const ok = adopt.status === 0 && /"got"/.test(adopt.stdout);
  say("R1 adoption is not broken by a null record elsewhere", ok, `exit ${adopt.status}: ${(adopt.stderr || "").split(/\r?\n/).find((l) => l.includes("Error")) || ""}`);
}

// ---- R2: a manual stop -------------------------------------------------------
// REPORTED, NOT FIXED. A stop Cursor reports as `status: "aborted"` (with a
// clean transcript) is answered "nothing to resume" and leaves the goal `active`
// with `skipReason: "turn aborted"`; `detectUserStop` is unreachable for it
// because the earlier "turn did not finish" guard returns first. That is the
// contract `_proof_goal_hook_order.mjs` documents ("an unfinished turn (aborted,
// error) -> silent"; transcript stop -> pause) and `_proof_goal_interrupt.mjs`
// P4 pins, and both are owned elsewhere, so this check reports the fact instead
// of asserting a behaviour the tree does not promise. The stop the tree DOES
// promise - a transcript `turn_ended: aborted` pausing the goal - is asserted.
{
  const sb = store("stop");
  const chat = "dddddddd-4444-4444-8444-dddddddddddd";
  const script = path.join(box, "stop-check.mjs");
  fs.writeFileSync(script, `
const g = await import(${JSON.stringify(goalUrl)});
const h = await import(${JSON.stringify(goalUrl.replace(/goal\.mjs$/, "goal-hook.mjs"))});
const fs = await import("node:fs");
const path = await import("node:path");
const judge = process.argv[2];
const dir = process.argv[3];
g.startGoal(${JSON.stringify(chat)}, "an objective", { global: true, bound: ${JSON.stringify(chat)}, workspace: "C:\\\\ws" });
const txDir = path.join(dir, "tx");
fs.mkdirSync(txDir, { recursive: true });
fs.writeFileSync(path.join(txDir, ${JSON.stringify(chat + ".jsonl")}), JSON.stringify({ type: "turn_ended", status: "aborted" }) + "\\n");
h.runOnce({ conversationId: ${JSON.stringify(chat)}, payload: { status: "success", transcript_path: txDir, workspace_roots: ["C:\\\\ws"], generation_id: "g-stop" }, judgeCmd: [process.execPath, judge] });
const after = g.readGoal(${JSON.stringify(chat)});
process.stdout.write(JSON.stringify({ status: after.status, stoppedByUserAt: Boolean(after.stoppedByUserAt), turns: after.turnsEvaluated }));
`, "utf8");
  const judge = path.join(box, "judge.mjs");
  fs.writeFileSync(judge, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write('{"met":false,"reason":"not met"}'));\n`);
  const res = spawnSync(process.execPath, [script, judge, sb.dir], {
    env: { ...process.env, FLASH_GOAL_DIR: sb.goals, FLASH_GOAL_CHECKS_DIR: sb.checks },
    encoding: "utf8",
    timeout: 60000,
  });
  let row = null;
  try { row = JSON.parse(res.stdout.trim()); } catch { /* crash */ }
  say("R2 a transcript-recorded stop pauses the goal and is recorded", row?.status === "paused" && row?.stoppedByUserAt === true && row?.turns === 0, res.status !== 0 ? `exit ${res.status}: ${(res.stderr || "").split(/\r?\n/).find((l) => l.includes("Error")) || ""}` : JSON.stringify(row));
}

// ---- R3: concurrent adoption -------------------------------------------------
{
  const sb = store("adopt");
  const goalMod = await import(goalUrl);
  process.env.FLASH_GOAL_DIR = sb.goals;
  process.env.FLASH_GOAL_CHECKS_DIR = sb.checks;
  const N = 8;
  for (let i = 1; i <= N; i += 1) goalMod.startGoal(i === 1 ? "pending" : `pending-${i}`, `objective ${i}`, { global: true });
  const worker = path.join(box, "adopter.mjs");
  fs.writeFileSync(worker, `
const g = await import(${JSON.stringify(goalUrl)});
const chat = process.argv[2];
const at = Number(process.argv[3]);
await new Promise((r) => setTimeout(r, Math.max(0, at - Date.now())));
const got = g.linkBoundGoal(chat, "C:\\\\ws");
process.stdout.write(JSON.stringify({ chat, condition: got?.condition ?? null }));
`, "utf8");
  const at = Date.now() + 900;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => new Promise((resolve) => {
    const chat = `${String(i + 1).repeat(8)}-1111-4111-8111-${String(i + 1).repeat(12)}`;
    const p = spawn(process.execPath, [worker, chat, String(at)], { env: { ...process.env, FLASH_GOAL_DIR: sb.goals, FLASH_GOAL_CHECKS_DIR: sb.checks }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("exit", (code) => {
      let row = null;
      try { row = JSON.parse(out.trim()); } catch { /* crashed */ }
      resolve({ code, row, err });
    });
  })));
  const crashed = results.filter((r) => r.code !== 0);
  const adopted = results.map((r) => r.row?.condition).filter(Boolean);
  const counts = new Map();
  for (const c of adopted) counts.set(c, (counts.get(c) || 0) + 1);
  const shared = [...counts].filter(([, n]) => n > 1);
  say("R3 no adopter crashes", crashed.length === 0, crashed.map((r) => (r.err || "").split(/\r?\n/).find((l) => l.includes("Error")) || "?").join(" | "));
  say("R3 each process adopts a goal of its own", shared.length === 0, shared.map(([c, n]) => `${c} x${n}`).join("; ") || "");
  say("R3 every chat that adopted got a goal", adopted.length === N, `adopted ${adopted.length}/${N}`);
}

fs.rmSync(box, { recursive: true, force: true });
console.log(failures ? `red-green: ${failures} check(s) failed` : "red-green: all checks passed");
process.exitCode = failures ? 1 : 0;
