#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 120000
 *
 * Round 2 (concurrency / crash safety / resource exhaustion) of the adversarial
 * audit. Every case failed on the code before this file was added; each is
 * reproduced here so it cannot come back. All state is a temp sandbox; no live
 * goal, no network, no slot.
 *
 *   R2-1  a future-mtime lock and a lock held past the old 1.5 s deadline never
 *         let two writers proceed unlocked (old: the deadline proceeded unlocked,
 *         a future mtime was never stale; 2 of 4 / 3 of 4 updates were lost)
 *   R2-2  clear racing a verdict leaves the goal cleared (old: it came back ~7/12)
 *   R2-2b every mutator refuses to recreate a cleared goal (old: the tombstone
 *         lived in `updateGoal` only, so the whole-record writers skipped it)
 *   R2-2c revert and adoption racing a clear never recreate the goal (old: 13/16
 *         for revert, 2/16 for adoption, measured before the single write gate)
 *   R2-3  two chats stopping on the same pending goal never both adopt it (15/15)
 *   R2-4  event-log rotation keeps `deliveryProof` proven and bounds total history
 *         (old: proven flipped true -> false; .1 was overwritten)
 *   R2-5  the per-turn claim is keyed on chat AND turn (two chats sharing a
 *         generation id each answered; a true duplicate is still suppressed)
 *   R2-6  the newest turn of a huge transcript reaches the judge (old: the oldest
 *         200 KB was kept and the newest work dropped)
 *   R2-7  a killed writer's orphan temp file is swept, not kept forever
 *   R2-8  importing the hook's dependencies writes nothing to stdout (old:
 *         goal-judge's CLI ran at import and printed config before the answer)
 *   R2-9  a never-closed stdin still exits quickly with exactly one JSON line
 *
 * Usage: node bridge/_proof_goal_chaos2.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "goal.mjs");
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-chaos2-"));
const CLI_URL = pathToFileURL(CLI).href;

delete process.env.CURSOR_CONVERSATION_ID;
delete process.env.FLASH_GOAL_CONVERSATION;
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");
process.env.FLASH_GOAL_ROOT = box;

const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

/** A fresh store per case, so one can never explain another's result. */
function fresh(tag) {
  const dir = fs.mkdtempSync(path.join(box, `${tag}-`));
  process.env.FLASH_GOAL_DIR = path.join(dir, "goals");
  process.env.FLASH_GOAL_CHECKS_DIR = path.join(dir, "checks");
  return dir;
}
const env = () => ({ ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_CHECKS_DIR: process.env.FLASH_GOAL_CHECKS_DIR, FLASH_GOAL_ROOT: box });

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

function worker(name, body) {
  const file = path.join(box, `${name}-${Math.random().toString(36).slice(2, 8)}.mjs`);
  fs.writeFileSync(file, `const g = await import(${JSON.stringify(CLI_URL)});\nawait new Promise((r) => setTimeout(r, Math.max(0, Number(process.argv[2]) - Date.now())));\n${body}\n`, "utf8");
  return file;
}
function run(file, args = []) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [file, ...args], { env: env(), stdio: "ignore", windowsHide: true });
    // A RACING worker is allowed to lose. `clear` can win and make a revert or an
    // adoption a no-op, and the goal layer may refuse a write with a non-zero exit -
    // that is the scenario under test, not a failure. What is asserted is the
    // OUTCOME (no goal recreated beside its tombstone, one adoption, a write not
    // lost), never the racer's exit code. Rejecting here made this proof flaky under
    // load: it passed 8 times then failed on the 9th purely because the timing
    // changed which worker won.
    p.on("exit", (code) => resolve({ code }));
    p.on("error", reject);
  });
}

// R2-1  a lock held past the deadline, and a future-mtime lock, never lose a write.
await check("R2-1 a held lock and a future-mtime lock never let two writers proceed unlocked", async () => {
  fresh("r1");
  g.startGoal("r1", "deadline objective", { global: true, bound: "r1" });
  const verdict = worker("verdict", `g.recordVerdict("r1", { met: false, reason: "w-" + process.argv[3] });`);

  // (a) a live holder keeps the lock fresh for 2.2 s - longer than the old deadline.
  const lock = `${g.goalFile("r1")}.lock`;
  const holder = path.join(box, "holder.mjs");
  fs.writeFileSync(holder, `import fs from "node:fs";
const lock = ${JSON.stringify(lock)};
fs.writeFileSync(lock, "holder", { flag: "wx" });
const end = Date.now() + 2200;
const t = setInterval(() => { const now = new Date(); try { fs.utimesSync(lock, now, now); } catch {} }, 40);
setTimeout(() => { clearInterval(t); try { fs.unlinkSync(lock); } catch {} }, 2200);
`, "utf8");
  const holderP = spawn(process.execPath, [holder], { stdio: "ignore", windowsHide: true });
  const holderExit = new Promise((r) => holderP.on("exit", r));
  await new Promise((r) => setTimeout(r, 120));
  const at = Date.now() + 40;
  await Promise.all([0, 1, 2, 3].map((i) => run(verdict, [String(at), String(i)])));
  await holderExit;
  assert.equal(g.readGoal("r1").turnsEvaluated, 4, "a held lock let a write slip through unlocked");

  // (b) a lock with a future mtime (clock skew / copied file) is broken, not held.
  g.recordVerdict("r1", { met: true, reason: "reset" }); // finish this run
  g.startGoal("r1", "future lock objective", { global: true, bound: "r1" });
  const future = new Date(Date.now() + 3600_000);
  fs.writeFileSync(lock, "99999999", "utf8");
  fs.utimesSync(lock, future, future);
  const t0 = Date.now();
  await Promise.all([0, 1, 2, 3].map((i) => run(verdict, [String(Date.now() + 30), String(i)])));
  assert.equal(g.readGoal("r1").turnsEvaluated, 4, "a future-mtime lock lost updates");
  assert.ok(Date.now() - t0 < 20000, "a future-mtime lock was waited on as if live");
});

// R2-2  clear vs a concurrent verdict: the goal must stay cleared.
await check("R2-2 a clear racing a verdict does not resurrect the goal", async () => {
  const dir = fresh("r2");
  const clearW = worker("clear", `g.clearGoal("r2");`);
  const verdictW = worker("late", `g.recordVerdict("r2", { met: false, reason: "late verdict" });`);
  let resurrected = 0;
  for (let i = 0; i < 12; i += 1) {
    g.startGoal("r2", "resurrect objective", { global: true, bound: "r2" });
    const at = Date.now() + 60;
    await Promise.all([run(clearW, [String(at)]), run(verdictW, [String(at + (i % 4))])]);
    if (g.readGoal("r2")) resurrected += 1;
  }
  assert.equal(resurrected, 0, `the cleared goal came back ${resurrected}/12 times`);
  assert.ok(fs.existsSync(dir), "sandbox vanished");
});

// R2-2b EVERY mutator, not only the one that goes through `updateGoal`: after a
// clear, each must leave no goal file and must not throw. Round 2 put the
// tombstone check inside `updateGoal` alone, so the functions that write a whole
// record (revertGoal, linkBoundGoal) still recreated a cleared goal beside its
// own tombstone - measured 13/16 for revert and 2/16 for adoption in a race.
await check("R2-2b every mutator refuses to resurrect a cleared goal", async () => {
  const chat = "cccccccc-2222-2222-2222-222222222222";
  const mutators = {
    recordVerdict: (c) => g.recordVerdict(c, { met: false, reason: "late" }),
    recordEvidence: (c) => g.recordEvidence(c, "late evidence"),
    recordSkip: (c) => g.recordSkip(c, "late skip"),
    recordFailure: (c) => g.recordFailure(c, "late judge failure"),
    recordQuotaFailure: (c) => g.recordQuotaFailure(c, { provider: "Claude", window: "weekly limit", status: "429" }),
    amendGoal: (c) => g.amendGoal(c, "extra scope"),
    resumeGoal: (c) => g.resumeGoal(c),
    bindGoal: (c) => g.bindGoal(c),
    noteUserStop: (c) => g.noteUserStop(c, "late stop"),
    pauseGoal: (c) => g.pauseGoal(c, "late pause"),
    linkBoundGoal: (c) => g.linkBoundGoal(c, "C:\\Users\\armad\\Documents\\reversecursor"),
    revertGoal: (c) => g.revertGoal(c),
    rememberCheck: (c) => g.rememberCheck(c, { met: false, reason: "late check" }),
    clearGoal: (c) => g.clearGoal(c),
  };
  const failed = [];
  for (const [name, call] of Object.entries(mutators)) {
    fresh(`r2b-${name}`);
    g.startGoal(chat, "objective that was cleared", { global: true, bound: chat });
    g.bindGoal(chat);
    // A history entry too, so `revertGoal` has something it genuinely wants to
    // restore: the interesting case is a revert with a live archive beside a clear.
    g.startGoal(chat, "objective that replaced it", { global: true, bound: chat });
    g.clearGoal(chat);
    assert.equal(fs.existsSync(g.goalFile(chat)), false, `${name}: fixture did not clear`);
    let threw = "";
    try { call(chat); } catch (e) { threw = e.message; }
    if (threw) failed.push(`${name} threw: ${threw}`);
    if (fs.existsSync(g.goalFile(chat))) {
      const back = g.readGoal(chat);
      failed.push(`${name} resurrected the goal (status=${back?.status}, checks=${back?.turnsEvaluated})`);
    }
  }
  assert.deepEqual(failed, [], failed.join(" | "));
});

// R2-2c The two writers that bypassed `updateGoal` under real concurrency.
await check("R2-2c revert and adoption racing a clear never recreate the goal", async () => {
  const chat = "dddddddd-3333-3333-3333-333333333333";
  const cases = {
    revert: (c) => `g.revertGoal(${JSON.stringify(c)});`,
    adoption: (c) => `g.linkBoundGoal(${JSON.stringify(c)}, "C:\\\\Users\\\\armad\\\\Documents\\\\reversecursor");`,
  };
  for (const [kind, body] of Object.entries(cases)) {
    let resurrected = 0;
    for (let i = 0; i < 10; i += 1) {
      fresh(`r2c-${kind}`);
      if (kind === "revert") {
        g.startGoal(chat, "first direction", { global: true, bound: chat });
        g.bindGoal(chat);
        g.startGoal(chat, "second direction", { global: true, bound: chat });
      } else {
        g.startGoal("pending", "adoptable direction", { global: true });
        g.startGoal(chat, "objective being cleared", { global: true, bound: chat });
      }
      const loser = worker(kind, body(chat));
      const clearer = worker("clearer", `g.clearGoal(${JSON.stringify(chat)});`);
      const at = Date.now() + 80;
      await Promise.all([
        run(loser, [String(at + (i % 5))]),
        run(clearer, [String(at + ((i + 2) % 5))]),
      ]);
      if (fs.existsSync(g.goalFile(chat)) && fs.existsSync(`${g.goalFile(chat)}.cleared`)) resurrected += 1;
    }
    assert.equal(resurrected, 0, `${kind} recreated a cleared goal beside its tombstone ${resurrected}/10 times`);
  }
});

// R2-3  two chats stopping on one pending goal must not both adopt it.
await check("R2-3 one pending goal is adopted by exactly one chat", async () => {
  for (let i = 0; i < 8; i += 1) {
    fresh("r3");
    g.startGoal("pending", "adopt me once", { global: true });
    const adopt = worker("adopt", `g.linkBoundGoal(process.argv[3], process.argv[4]);`);
    const chatA = `aaaa0000-0000-0000-0000-0000000000${String(i).padStart(2, "0")}`;
    const chatB = `bbbb0000-0000-0000-0000-0000000000${String(i).padStart(2, "0")}`;
    const at = Date.now() + 80;
    await Promise.all([
      run(adopt, [String(at), chatA, "C:\\Users\\armad\\Documents\\reversecursor"]),
      run(adopt, [String(at), chatB, "C:\\Users\\armad\\Documents\\reversecursor"]),
    ]);
    const both = Boolean(g.readGoal(chatA)) && Boolean(g.readGoal(chatB));
    assert.equal(both, false, `one pending goal drove BOTH chats (round ${i})`);
  }
});

// R2-4  rotation keeps the proof and bounds history.
await check("R2-4 rotation keeps deliveryProof proven across two rotations", async () => {
  const dir = fresh("r4");
  g.startGoal("r4", "rotation objective", { global: true, bound: "r4" });
  g.recordHookInvocation("r4", { keys: ["conversation_id"] });
  g.recordVerdict("r4", { met: false, reason: "first judgement" });
  assert.equal(g.deliveryProof().proven, true, "not proven before any rotation");
  // A hook runs as a FRESH process per stop, so each rotation is driven by its own
  // child: the child appends to a live log already near 1 MB, its first event
  // stats the file and rotates. Two rounds = the second rotation, the one that
  // overwrote .1 and lost the proof on HEAD. Pre-filling instead of appending
  // 8,400 events keeps the case fast without weakening it (the rotation, not the
  // event count, is the behaviour under test).
  const events = path.join(dir, "goals", "events.jsonl");
  const filler = "x".repeat(1023).concat("\n").repeat(1100); // ~1.07 MB, safely over 1 MiB
  const goalsDir = path.join(dir, "goals");
  const checksDir = path.join(dir, "checks");
  const rotate = worker("rotate", `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(events)}, ${JSON.stringify(filler)}, "utf8");
g.recordSkip("r4", "crossing " + process.argv[4]);`);
  for (let round = 0; round < 2; round += 1) {
    // Run in the r4 sandbox explicitly: `run`'s env was captured before `fresh` and
    // does not carry this case's dirs.
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [rotate, "fill", String(round)], {
        env: { ...process.env, FLASH_GOAL_DIR: goalsDir, FLASH_GOAL_CHECKS_DIR: checksDir, FLASH_GOAL_ROOT: box },
        stdio: "ignore", windowsHide: true,
      });
      p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`rotate exit ${code}`))));
      p.on("error", reject);
    });
    assert.equal(fs.existsSync(`${events}.1`), true, `rotation ${round + 1} did not run`);
    assert.equal(g.deliveryProof().proven, true, `the proof was lost on rotation ${round + 1}`);
  }
  const files = fs.readdirSync(path.join(dir, "goals")).filter((n) => n.startsWith("events.jsonl"));
  assert.deepEqual(files.sort(), ["events.jsonl", "events.jsonl.1"], `unexpected event files: ${files.join(",")}`);
});

// R2-5  per-turn claim is keyed on chat AND turn.
await check("R2-5 two chats sharing a generation id are each answered; a true duplicate is not", async () => {
  fresh("r5");
  g.startGoal("chat-one", "one", { global: true, bound: "chat-one" });
  g.startGoal("chat-two", "two", { global: true, bound: "chat-two" });
  const judge = path.join(box, "judge-r5.mjs");
  fs.writeFileSync(judge, "process.stdout.write('{\"met\":false,\"reason\":\"x\"}');\n");
  const cmd = [process.execPath, judge];
  const one = h.runOnce({ conversationId: "chat-one", payload: { status: "success", transcript: "t", generation_id: "SHARED" }, judgeCmd: cmd });
  const two = h.runOnce({ conversationId: "chat-two", payload: { status: "success", transcript: "t", generation_id: "SHARED" }, judgeCmd: cmd });
  assert.ok(one.followup_message, "chat-one lost its prompt to chat-two's claim");
  assert.ok(two.followup_message, "chat-two was skipped because chat-one claimed the same generation id");
  const dup = h.runOnce({ conversationId: "chat-two", payload: { status: "success", transcript: "t", generation_id: "SHARED" }, judgeCmd: cmd });
  assert.equal(dup.followup_message, "", "a genuine duplicate turn was answered twice");
});

// R2-6  the newest turn of a huge transcript reaches the judge.
await check("R2-6 the newest turn of a huge transcript is kept, not the oldest", async () => {
  const file = path.join(box, "huge.jsonl");
  const fd = fs.openSync(file, "w");
  const filler = `${JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "x".repeat(20000) }] } })}\n`;
  for (let i = 0; i < 2000; i += 1) fs.writeSync(fd, filler); // ~40 MB
  fs.writeSync(fd, `${JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "NEWEST-USEFUL-WORK" }] } })}\n`);
  fs.writeSync(fd, `${JSON.stringify({ type: "turn_ended", status: "success" })}\n`);
  fs.closeSync(fd);
  const t0 = Date.now();
  const text = h.turnTextFrom({ transcript_path: file });
  assert.match(text, /NEWEST-USEFUL-WORK/, "the newest work was truncated away");
  assert.ok(Date.now() - t0 < 5000, "reading a huge transcript was not bounded");
  // The window must also survive ONE row bigger than itself: round 2 read the raw
  // window, dropped the partial first line, and so lost an entire turn whose only
  // row was 600 KB (the judge saw an empty turn). `rowsOf` now aligns the window to
  // a row start.
  const oneBig = path.join(box, "one-big-row.jsonl");
  fs.writeFileSync(oneBig, [
    JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "OLD-TURN-WORK" }] } }),
    JSON.stringify({ type: "turn_ended", status: "success" }),
    JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "BIG-ROW-MARKER" + "Q".repeat(600000) }] } }),
    JSON.stringify({ type: "turn_ended", status: "success" }),
  ].join("\n") + "\n", "utf8");
  const bigText = h.turnTextFrom({ transcript_path: oneBig });
  assert.ok(bigText.length >= 199000, `an oversized row left only ${bigText.length} chars: it was dropped`);
  assert.match(bigText, /BIG-ROW-MARKER|Q{200}/, "the newest oversized row was dropped entirely");
});

// R2-7  an orphan temp file from a killed writer is swept, not kept.
await check("R2-7 a killed writer's orphan temp file is swept", async () => {
  fresh("r7");
  g.startGoal("r7", "sweep objective", { global: true, bound: "r7" });
  const target = g.goalFile("r7");
  const orphan = `${target}.424242.abcd1234.new`;
  fs.writeFileSync(orphan, "{ half written", "utf8");
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(orphan, old, old);
  g.recordVerdict("r7", { met: false, reason: "after the kill" });
  assert.equal(fs.existsSync(orphan), false, "the orphan temp file was left behind");
});

// R2-8  importing the hook's dependencies writes nothing to stdout.
await check("R2-8 importing goal-judge (for usableEffort) writes nothing to stdout", async () => {
  // The hook needs the effort sanitiser. It used to import it from goal-judge.mjs,
  // whose CLI body ran unconditionally at import and printed the whole judge-config
  // JSON to stdout BEFORE the hook's single `{"followup_message"}` line - so Cursor
  // could not parse the hook's answer and the goal silently never continued. The
  // sanitiser now lives in the side-effect-free goal.mjs.
  const probe = path.join(box, "import-probe.mjs");
  fs.writeFileSync(probe, `
const chunks = [];
const real = process.stdout.write.bind(process.stdout);
process.stdout.write = (x) => { chunks.push(String(x)); return true; };
await import(${JSON.stringify(pathToFileURL(path.join(HERE, "goal-hook.mjs")).href)});
const g = await import(${JSON.stringify(pathToFileURL(CLI).href)});
process.stdout.write = real;
let effort = null, threw = false;
try { effort = typeof g.usableEffort === "function" ? g.usableEffort(" medium ", "deepseek") : "missing"; } catch { threw = true; }
process.stderr.write(JSON.stringify({ bytes: chunks.join("").length, effort, threw }));
`, "utf8");
  const child = spawn(process.execPath, [probe], { env: env(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  await new Promise((r) => child.on("exit", r));
  let info = {};
  try { info = JSON.parse(err); } catch { /* fall through */ }
  assert.equal(out, "", `importing the hook leaked stdout: ${JSON.stringify(out.slice(0, 80))}`);
  assert.equal(info.bytes, 0, `importing goal-hook/goal wrote ${info.bytes} bytes to stdout`);
  assert.equal(info.threw, false, "importing the hook threw");
  assert.equal(info.effort, "", "usableEffort is missing from goal.mjs or lets an invalid effort through");
});

// R2-9  an open, never-closed stdin still exits quickly with one JSON line.
await check("R2-9 the hook exits fast with one JSON line on a never-closed stdin", async () => {
  fresh("r9");
  g.startGoal("r9", "stdin objective", { global: true, bound: "r9" });
  const child = spawn(process.execPath, [path.join(HERE, "goal-hook-entry.mjs")], { env: env(), stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const t0 = Date.now();
  const res = await Promise.race([
    new Promise((r) => child.on("exit", (code) => r({ kind: "exit", code }))),
    new Promise((r) => setTimeout(() => r({ kind: "HUNG" }), 11000)),
  ]);
  if (res.kind !== "exit") { try { child.kill(); } catch {} }
  assert.equal(res.kind, "exit", "the hook hung on an open stdin");
  assert.equal(res.code, 0, `the hook exited ${res.code}`);
  assert.ok(Date.now() - t0 < 10000, `the hook took ${Date.now() - t0}ms`);
  assert.deepEqual(Object.keys(JSON.parse(out.trim())), ["followup_message"], "the hook did not print exactly one object");
  // The pipe stdin must be released or the parent's event loop stays alive after
  // the child exits, and the whole proof file hangs after its last assertion (this
  // is what made the suite report a TIMEOUT at 120 s while every check passed).
  try { child.stdin.destroy(); } catch { /* already gone */ }
  try { child.stdout.destroy(); } catch { /* already gone */ }
  try { child.stderr.destroy(); } catch { /* already gone */ }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal chaos round 2: ${pass}/${pass + fail} passed`);
// A proof harness spawns child processes, arms a lock-refresh interval and opens
// pipes. Any one of those left armed keeps the event loop alive after the verdict
// is printed, which is how this file passed 9/9 and then made the suite report a
// 120 s TIMEOUT. The verdict is written; exit deliberately rather than depend on
// every handle in every case being released.
process.exit(fail ? 1 : 0);
