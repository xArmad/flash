/**
 * @proof-kind offline
 * @proof-timeout 120000
 *
 * Goal faults found in the December 2026 review, driven through the real hook
 * and the real command. All goal state lives in a temp folder.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { answered, fakeEngine, runNode } from "./_fake_engine.mjs";

const HERE = import.meta.dirname;
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-faults-"));
for (const name of ["FLASH_GOAL_JUDGE", "CURSOR_CONVERSATION_ID", "CURSOR_CONVERSATIONID"]) delete process.env[name];

let serial = 0;
let dir = "";
function sandbox() {
  dir = path.join(box, String(serial += 1));
  fs.mkdirSync(path.join(dir, "goals"), { recursive: true });
  Object.assign(process.env, {
    FLASH_GOAL_DIR: path.join(dir, "goals"),
    FLASH_GOAL_CHECKS_DIR: path.join(dir, "checks"),
    FLASH_GOAL_ROOT: dir,
    FLASH_GOAL_JUDGE_STATE: path.join(dir, "goal-judge.json"),
    FLASH_GO_ROOT: path.join(dir, "go"),
  });
}
sandbox();
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");
const picker = createRequire(import.meta.url)("./flash-switch/judge.js");
const { releaseFiles } = await import("./release-files.mjs");

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const NOT_MET = { met: false, phase: "working", reason: "not yet" };

/** A judge that keeps its prompt and answers with a verdict, or runs `body`. */
function judge(body) {
  const file = path.join(dir, `judge-${serial += 1}.mjs`);
  const reply = typeof body === "string" ? body : `process.stdout.write(${JSON.stringify(JSON.stringify(body))});`;
  fs.writeFileSync(file, `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(path.join(dir, "prompt.txt"))}, fs.readFileSync(0));\n${reply}\n`);
  return [process.execPath, file];
}
const judged = () => fs.readFileSync(path.join(dir, "prompt.txt"), "utf8");
const start = (condition = "all tests pass") => g.startGoal(A, condition, { bound: A });
const stop = (payload = {}, judgeCmd = judge(NOT_MET)) => h.runOnce({
  conversationId: A,
  payload: { status: "completed", generation_id: `g${serial += 1}`, ...(payload.transcript_path ? {} : { transcript: "work" }), ...payload },
  judgeCmd,
}).followup_message;
const command = (args, { env = {}, input = "", cwd, preload } = {}) => spawnSync(
  process.execPath,
  [...(preload ? ["--import", pathToFileURL(preload).href] : []), path.join(HERE, "goal.mjs"), ...args],
  { env: { ...process.env, ...env }, input, cwd, encoding: "utf8" },
);

const row = (role, block) => ({ role, message: { content: [block] } });
const said = (text) => row("assistant", { type: "text", text });
const ran = (line) => row("assistant", { type: "tool_use", name: "Shell", input: { command: line } });
const asked = (text) => row("user", { type: "text", text });
const END = { type: "turn_ended", status: "success" };
function transcript(...rows) {
  const file = path.join(dir, `chat-${serial += 1}.jsonl`);
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  return { transcript_path: file };
}

let failed = 0;
async function check(name, run) {
  sandbox();
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${String(error.message).slice(0, 300)}`); }
}

await check("G1 a judge that fails does not stop the goal; three in a row pause it and say so", () => {
  const broken = [
    'process.stderr.write("goal-ask: timed out"); process.exit(2);',
    "",
    'process.stdout.write("Looks good to me");',
  ];
  start();
  for (const body of broken.slice(0, 2)) assert.match(stop({}, judge(body)), /Continue working/);
  assert.match(stop({}, judge(broken[2])), /Goal paused/);
  assert.equal(g.readGoal(A).status, "paused");
});

await check("G2 a turn that ended with an error is continued, a few times", () => {
  start();
  const error = { status: "error" };
  assert.match(stop(error), /ended with an error[\s\S]*Make concrete progress/);
  assert.match(stop(error), /Continue working/);
  stop();
  const replies = Array.from({ length: 5 }, () => stop(error));
  assert.equal(replies.filter(Boolean).length, 3, "a clean turn starts the count again");
  assert.equal(g.readGoal(A).status, "paused");
});

await check("G3 the hourly limit pauses the goal in the chat, and a resume starts a new count", () => {
  start();
  const ledger = path.join(process.env.FLASH_GOAL_DIR, ".hook", "injected.log");
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(ledger, `${Date.now() - 60_000}\t${A}\n`.repeat(h.MAX_FOLLOWUPS_PER_HOUR));
  assert.match(stop(), /Goal paused[\s\S]*prompts in the last hour/);
  assert.equal(g.readGoal(A).status, "paused");
  g.resumeGoal(A);
  assert.match(stop(), /Continue working/);
});

await check("G4 a goal paused for the judge's quota goes on when the judge answers again", () => {
  start();
  const out = judge('process.stderr.write("goal-ask: HTTP 429 Claude hit its five-hour usage limit (quota exceeded; resets at 3:00 PM, in 1 min)."); process.exit(2);');
  assert.match(stop({}, out), /Goal paused/);
  assert.equal(stop({}, out), "", "the same pause is announced once");
  assert.match(stop(), /Continue working/);
  assert.equal(g.readGoal(A).status, "active");
});

await check("G5 a new install has a working judge, and the picker shows the one that is used", async () => {
  const settings = () => { process.env.FLASH_ROOT = dir; try { return picker.readConfig().judge; } finally { delete process.env.FLASH_ROOT; } };
  assert.equal(settings(), "claude");
  fs.mkdirSync(path.join(process.env.FLASH_GO_ROOT, "one"), { recursive: true });
  fs.writeFileSync(path.join(process.env.FLASH_GO_ROOT, "one", "key.bin"), "x");
  assert.equal(settings(), "deepseek");
  start();
  const engine = await fakeEngine(({ res }) => answered(res, JSON.stringify(NOT_MET)), { external: { enabled: false, api_key: "" } });
  try {
    const { stdout } = await runNode(["--no-warnings", path.join(HERE, "goal-hook-entry.mjs")], {
      env: { ...engine.env, USERPROFILE: dir, HOME: dir },
      input: JSON.stringify({ conversation_id: A, generation_id: "g", status: "completed", transcript: "half done" }),
    });
    assert.match(JSON.parse(stdout).followup_message, /Continue working/, g.readGoal(A).lastReason);
    assert.equal(engine.asks[0].body.model, "deepseek-v4.1-flash");
  } finally {
    await engine.close();
  }
});

await check("G6 the recorded proof reaches the judge on every check", () => {
  start();
  g.recordEvidence(A, "npm test printed 88 passed");
  stop(transcript(asked("go"), said("tidied up"), END));
  assert.match(judged(), /npm test printed 88 passed/);
});

await check("G7 the end of a long turn reaches the judge, and the cut is stated", () => {
  start();
  const lookups = Array.from({ length: 900 }, (_, i) => ran(`${i} ${"x".repeat(330)}`));
  stop(transcript(asked("go"), said("FIRST WORDS"), ...lookups, said("LAST WORDS: 88/88 pass"), END));
  assert.match(judged(), /LAST WORDS: 88\/88 pass/);
  assert.match(judged(), /earlier text not shown/);
});

await check("G8 a goal that is met is finished, even while something else still runs", () => {
  start();
  assert.match(stop({}, judge({ met: true, phase: "waiting", reason: "all pass; a soak still runs" })), /Goal complete/);
});

await check("G9 progress is what the turn did, not how the judge words its answer", () => {
  start();
  const reworded = (i) => judge({ ...NOT_MET, reason: `no test run shown, wording ${i}` });
  for (let i = 0; i < 6; i += 1) stop(transcript(asked("go"), said(`I looked at it again, take ${i}.`), END), reworded(i));
  assert.equal(g.readGoal(A).status, "paused", "six turns that did nothing were all followed up");
  sandbox();
  start();
  for (let i = 0; i < 6; i += 1) stop(transcript(asked("go"), ran(`fix test ${i}`), said("Fixed one more."), END));
  assert.equal(g.readGoal(A).status, "active", "a goal that was moving was paused");
});

await check("G10 a chat without a goal cannot read or change another chat's", () => {
  start("chat A's objective");
  for (const args of [["evidence", "pending", "from chat B"], ["pause", "pending"], ["status", "pending"], ["clear", "pending"]]) {
    assert.match(command(args, { env: { CURSOR_CONVERSATION_ID: B } }).stdout, /No goal set/, args[0]);
  }
  assert.equal(g.readGoal(A).status, "active");
  assert.equal(g.readGoal(A).evidence, undefined);
});

await check("G11 a goal set in one project is not taken by a chat in another", () => {
  const [one, two] = ["one", "two"].map((name) => path.join(dir, name));
  fs.mkdirSync(path.join(one, "src"), { recursive: true });
  command(["set-any", "pending", "ship project one"], { cwd: path.join(one, "src") });
  assert.equal(g.linkBoundGoal(B, two), null);
  assert.equal(g.linkBoundGoal(A, one)?.condition, "ship project one");
});

await check("G12 a goal file held open for a moment is still saved; one that stays held is reported", () => {
  start();
  const held = (ms) => {
    const file = path.join(dir, `held-${ms}.mjs`);
    fs.writeFileSync(file, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
const until = Date.now() + ${ms};
fs.renameSync = (from, to) => {
  if (String(from).endsWith(".new") && Date.now() < until) throw Object.assign(new Error("held"), { code: "EPERM" });
  return rename(from, to);
};
syncBuiltinESMExports();
`);
    return file;
  };
  assert.match(command(["evidence", A, "88 passed"], { preload: held(400) }).stdout, /Evidence recorded/);
  assert.equal(g.readGoal(A).evidence, "88 passed");
  const refused = command(["evidence", A, "99 passed"], { preload: held(60_000) });
  assert.doesNotMatch(refused.stdout, /Evidence recorded/);
  assert.match(refused.stdout, /Not saved/);
  assert.notEqual(refused.status, 0);
});

await check("G13 `-` reads the goal from stdin", () => {
  command(["set", A, "-"], { input: "the real brief" });
  assert.equal(g.readGoal(A).condition, "the real brief");
});

await check("G14 Test the judge passes only on an answer the hook can use", async () => {
  const probe = (answer) => {
    const file = path.join(dir, `answer-${serial += 1}.mjs`);
    fs.writeFileSync(file, `import fs from "node:fs"; fs.readFileSync(0); process.stdout.write(${JSON.stringify(answer)});`);
    return picker.probe({ flashRoot: path.dirname(HERE), config: { judge: "deepseek", model: "m" }, exec: (exe, args, options) => spawn(exe, [file], options) });
  };
  assert.equal((await probe("JUDGE-OK")).ok, false);
  assert.equal((await probe(JSON.stringify(NOT_MET))).ok, true);
});

await check("G15 a failed check records why, not Node's warnings", () => {
  start();
  const noise = "(node:1) ExperimentalWarning: SQLite is an experimental feature\\n(Use `node --trace-warnings ...`)\\n".repeat(4);
  stop({}, judge(`process.stderr.write(${JSON.stringify(noise.replace(/\\n/g, "\n"))} + "goal-ask: every account is cooling\\n"); process.exit(2);`));
  assert.match(g.readGoal(A).lastReason, /every account is cooling/);
  assert.doesNotMatch(g.readGoal(A).lastReason, /ExperimentalWarning/);
});

await check("G16 a turn after a stop is judged on its own work, before Cursor marks it ended", () => {
  start();
  const stopped = { type: "turn_ended", status: "error", error: "User aborted request" };
  assert.match(stop(transcript(asked("go"), said("old work"), stopped, asked("carry on"), ran("npm test"), said("NEW WORK"))), /Continue working/);
  assert.match(judged(), /NEW WORK/);
});

await check("G17 the release ships the command that switches the judge", () => {
  assert.ok(releaseFiles().includes("bridge/goal-judge.mjs"));
});

await check("G18 a wait is recorded in the agent's words, not the prompt's", () => {
  start();
  stop(transcript(asked("<user_query>Briefly inform the user</user_query>"), said("Both subagents are still running."), END), judge({ ...NOT_MET, phase: "waiting" }));
  assert.match(g.readGoal(A).skipReason, /Both subagents are still running/);
  assert.doesNotMatch(g.readGoal(A).skipReason, /user_query/);
});

await check("G19 every word that clears a goal clears it, and a sentence starting with one does not", () => {
  const say = (text) => command(["set-any", "pending", text], { env: { CURSOR_CONVERSATION_ID: A } }).stdout;
  for (const word of g.CLEAR_ALIASES) {
    start();
    assert.match(say(word), /Goal cleared/, word);
    assert.equal(g.readGoal(A), null, word);
  }
  say("clear the build cache and rebuild");
  assert.equal(g.readGoal(A).condition, "clear the build cache and rebuild");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
