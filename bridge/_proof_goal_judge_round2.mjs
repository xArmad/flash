#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * Round 2 of the adversarial audit: the judge path's own fixes must not hide a
 * newer bug. Each letter is a failure found by diffing round 1, reproduced here
 * so the fix cannot regress.
 *
 *   R1  a key echoed back with a line break or a space is still redacted
 *   R2  a key wrapped across lines never reaches the goal's stored failure reason
 *   R3  a huge or infinite judge budget is clamped (AbortSignal cannot take it)
 *   R4  the Claude path gives every target a fair share, so a hanging first
 *       target cannot spend the whole budget and leave the transport untried
 *   R5  an invalid stored effort is not sent by the hook (sanitised, per request)
 *   R6  a save survives a Windows sharing violation and leaves no temp file
 *
 * Every letter is driven against a local stub; no engine, no internet, no
 * quota. The owner's live config and goals are never read or written: all state
 * goes to a temp FLASH_GOAL_DIR / FLASH_GOAL_JUDGE_STATE / fake home.
 *
 * R4 names the stub's own port in FLASH_GUARD_PORTS: under `_run_proofs --offline`
 * the network guard treats any loopback port as live unless a proof says
 * otherwise, and this is the one proof that needs a loopback server.
 *
 * Usage: node bridge/_proof_goal_judge_round2.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASK = path.join(HERE, "goal-ask.mjs");
const JUDGE = path.join(HERE, "goal-judge.mjs");
const HOOK = path.join(HERE, "goal-hook.mjs");
const KEY = "sk-OPENCODE-ROUND2-0123456789abcdefghijklmnopqrstuv";

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); }
  catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A temp home with a fake engine database, so no real 93 GB file is opened. */
function fakeHome(rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "judge-r2-home-"));
  const dir = path.join(home, ".cursor-byok-v3");
  fs.mkdirSync(dir, { recursive: true });
  const s = new DatabaseSync(path.join(dir, "cursor-byok.db"));
  s.exec("create table model_configs (display_name text, model_id text, api_key text, base_url text, sort_order integer)");
  const ins = s.prepare("insert into model_configs values (?,?,?,?,?)");
  rows.forEach((r, i) => ins.run(r.label, r.modelId || "deepseek-v4.1-flash", r.apiKey, r.baseUrl, i));
  s.close();
  return home;
}

function stub(handler) {
  const state = { hits: [], bases: [] };
  const server = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      state.hits.push(req.url);
      handler({ req, res, n: state.hits.length, bases: state.bases });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    state.base = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    resolve(state);
  }));
}

function run(script, args, { home, env = {}, input = "", timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, USERPROFILE: home, ...env },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, ms: Date.now() - started }); });
    child.stdin.end(input);
  });
}

/** Longest contiguous run of `key` that appears verbatim in `text`. */
function longestFragment(text, key) {
  let longest = 0;
  for (let i = 0; i < key.length; i += 1) {
    for (let j = i + longest + 1; j <= key.length; j += 1) {
      if (text.includes(key.slice(i, j))) longest = j - i; else break;
    }
  }
  return longest;
}

// R1: redaction under wrapping.
{
  // The key must not have a hyphen exactly where a wrapper breaks the line, or
  // no long fragment survives by luck and the test proves nothing. These keys
  // are all alphanumerics after "sk-", so any break splits a long token.
  const keys = {
    "an 'sk-' key": `sk-${"OPENCODE0123456789".repeat(3)}`,
    "a hyphenated 'sk-ant-' key": `sk-ant-${"oat01abcdefghijklmnop".repeat(2)}`,
    "a hex key": "0123456789abcdef0123456789abcdef0123456789abcdef",
  };
  const styles = {
    "a line break every 18": (k) => k.match(/.{1,18}/g).join("\n"),
    "a line break every 10": (k) => k.match(/.{1,10}/g).join("\n"),
    "a space every 20": (k) => k.match(/.{1,20}/g).join(" "),
    "CRLF every 24": (k) => k.match(/.{1,24}/g).join("\r\n"),
  };
  for (const [keyName, key] of Object.entries(keys)) {
    for (const [styleName, wrap] of Object.entries(styles)) {
      await check(`R1 ${keyName} echoed back with ${styleName} is redacted`, async () => {
        const s = await stub(({ res }) => { res.writeHead(401); res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${wrap(key)}` } })); });
        const home = fakeHome([{ label: "Echo", apiKey: key, baseUrl: `${s.base}/opencode` }]);
        const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash"], { home });
        const out = `${r.stdout}${r.stderr}`.replace(/\(node:\d+\).*?\n/g, "");
        const leaked = longestFragment(out, key);
        await s.close();
        fs.rmSync(home, { recursive: true, force: true });
        assert.ok(leaked < 8, `${leaked} characters of the ${keyName} survived: ${JSON.stringify(out.trim().slice(-160))}`);
      });
    }
  }
}

// R2: end to end, a wrapped key never reaches the goal's stored state.
await check("R2 a wrapped key never reaches the goal record or event log", async () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-r2-leak-"));
  const home = path.join(box, "home");
  const dir = path.join(home, ".cursor-byok-v3");
  fs.mkdirSync(dir, { recursive: true });
  const goals = path.join(box, "state", "goals");
  fs.mkdirSync(goals, { recursive: true });
  const chat = "r2-leak-chat";
  const wrapped = KEY.match(/.{1,18}/g).join("\n");
  const s = await stub(({ res }) => { res.writeHead(401); res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${wrapped}` } })); });
  const db = new DatabaseSync(path.join(dir, "cursor-byok.db"));
  db.exec("create table model_configs (display_name text, model_id text, api_key text, base_url text, sort_order integer)");
  db.prepare("insert into model_configs values (?,?,?,?,?)").run("Echo", "deepseek-v4.1-flash", KEY, `${s.base}/opencode`, 0);
  db.close();
  fs.writeFileSync(path.join(box, "state", "goal-judge.json"), JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }) + "\n");
  fs.writeFileSync(path.join(goals, `${chat}.json`), JSON.stringify({
    conversationId: chat, condition: "the tests pass", objective: "make the tests pass", status: "active",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), loopCount: 0,
    boundConversationId: chat, failedEvals: 0, turnsEvaluated: 0,
  }, null, 2) + "\n");
  const payload = JSON.stringify({
    conversation_id: chat, status: "success", generation_id: "gen-r2-leak", loop_count: 0,
    workspace_roots: ["C:\\Users\\armad\\Documents\\reversecursor"],
  });
  const hook = await run(path.join(HERE, "goal-hook-entry.mjs"), [], { home, env: { FLASH_GOAL_DIR: goals }, input: payload });
  await s.close();
  const leaked = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      // The fake engine database legitimately holds the key: it is the store the
      // judge read it from, not an output. Only the goal state is under audit.
      if (full.includes(`${path.sep}.cursor-byok-v3${path.sep}`)) continue;
      const text = fs.readFileSync(full, "utf8");
      const n = longestFragment(text, KEY);
      if (n >= 8) leaked.push(`${path.relative(box, full)}: ${n} chars`);
    }
  })(box);
  fs.rmSync(box, { recursive: true, force: true });
  assert.deepEqual(leaked, [], `a key fragment reached: ${leaked.join(", ")}`);
  assert.equal(hook.status, 0, `the hook exited ${hook.status}: ${hook.stderr.slice(0, 200)}`);
});

// R3: a budget AbortSignal can accept.
await check("R3 an infinite or huge budget is clamped to a usable timer", async () => {
  const { judgeBudgetMs } = await import("./goal-ask.mjs");
  for (const outer of ["Infinity", "1e400", "99999999999999", "2147483647", "3000000000"]) {
    process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS = outer;
    const { budget, row } = judgeBudgetMs();
    let usable = true;
    try { AbortSignal.timeout(budget); AbortSignal.timeout(row); } catch { usable = false; }
    assert.ok(usable, `outer=${outer} gave budget=${budget} row=${row}, which AbortSignal rejects`);
    assert.ok(Number.isInteger(budget) && budget > 0, `budget is not a positive integer for outer=${outer}`);
    assert.ok(Number.isInteger(row) && row > 0, `row is not a positive integer for outer=${outer}`);
  }
  delete process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS;
  for (const rowEnv of ["-5", "0", "abc", "1e9"]) {
    process.env.FLASH_GOAL_ROW_TIMEOUT_MS = rowEnv;
    const { row } = judgeBudgetMs();
    assert.ok(Number.isInteger(row) && row > 0, `rowEnv=${rowEnv} gave row=${row}`);
  }
  delete process.env.FLASH_GOAL_ROW_TIMEOUT_MS;
});

// R4: the Claude path shares the budget across its targets.
await check("R4 a hanging first Claude target does not starve the transport", async () => {
  const held = [];
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    req.on("data", () => {});
    req.on("end", () => {
      if (req.url.startsWith("/first")) { held.push(res); return; } // never answers
      res.end(JSON.stringify({ content: [{ type: "text", text: '{"met": true, "reason": "transport"}' }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // Two targets, injected so this never names (or reaches) a live port: a
  // hanging first, then one that answers. Only the loopback stub is contacted.
  const targets = [`${base}/first`, `${base}/second`];
  process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS = "4000";
  const { ask } = await import("./goal-ask.mjs");
  let result;
  try {
    result = await Promise.race([
      ask({ prompt: "x", targets }),
      new Promise((r) => setTimeout(() => r({ ok: false, error: "the proof's own 9 s wall clock expired" }), 9000)),
    ]);
  } finally {
    delete process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS;
  }
  for (const h of held) try { h.destroy(); } catch { /* gone */ }
  server.closeAllConnections?.(); server.close();
  assert.ok(!/wall clock/.test(String(result.error)), "the Claude path hung past 9 s on its first target");
  // Measured: the hanging first target is cut at its share and the healthy
  // target behind it answers. Round 1 gave the first target the whole budget,
  // so it was the only one reached and the transport was never asked.
  assert.equal(hits, 2, `expected the hanging target then one healthy one, the stub saw ${hits}`);
  assert.equal(result.ok, true, `the healthy target behind the hang did not answer: ${String(result.error).slice(0, 200)}`);
  assert.ok(/\/second$/.test(String(result.url)), `the wrong target answered: ${result.url}`);
  assert.ok(/\/first$/.test(String(result.url)) === false, "the hanging target was reported as the answer");
});

// R5: the effort the hook reads is sanitised, so a bad file cannot fail every turn.
await check("R5 an invalid stored effort is not sent by the hook", async () => {
  const { usableEffort } = await import("./goal.mjs");
  for (const [stored, expected] of [["medium", ""], [" HIGH ", "high"], ["low", "low"], ["max", "max"], ["", ""], [5, ""], [null, ""]]) {
    assert.equal(usableEffort(stored, "deepseek"), expected, `effort ${JSON.stringify(stored)} -> ${usableEffort(stored, "deepseek")}`);
  }
  assert.equal(usableEffort("max", "claude"), "", "a Claude judge must never send a reasoning level");
  // And driven through the hook: a "medium" file must not make the judge refuse.
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-r2-effort-"));
  const goals = path.join(box, "state", "goals");
  fs.mkdirSync(goals, { recursive: true });
  fs.writeFileSync(path.join(box, "state", "goal-judge.json"), JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "medium" }) + "\n");
  const home = fakeHome([]); // no rows: the run must fail on ROWS, not on effort
  const { askJudge } = await import("./goal-hook.mjs");
  const oldDir = process.env.FLASH_GOAL_DIR;
  const oldHome = process.env.USERPROFILE;
  process.env.FLASH_GOAL_DIR = goals;
  process.env.USERPROFILE = home;
  let message = "";
  try { askJudge("judge this", undefined); } catch (e) { message = e.message; }
  finally {
    if (oldDir === undefined) delete process.env.FLASH_GOAL_DIR; else process.env.FLASH_GOAL_DIR = oldDir;
    if (oldHome === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldHome;
  }
  fs.rmSync(box, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  assert.ok(message.length > 0, "the judge was expected to fail with no rows");
  assert.ok(!/effort must be one of/.test(message), `the hook still sent the invalid effort: ${message.slice(0, 160)}`);
});

// R6: a sharing violation during the atomic save is retried, and leaves no litter.
await check("R6 a save survives a Windows sharing violation with no temp file left", async () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-r2-save-"));
  const cfg = path.join(box, "goal-judge.json");
  fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "m", effort: "high" }) + "\n");
  const holderSrc = `
import fs from "node:fs";
const [file, ms] = process.argv.slice(2);
const fd = fs.openSync(file, "r");
process.stdout.write("held\\n");
await new Promise((r) => setTimeout(r, Number(ms)));
fs.closeSync(fd);
`;
  const holderPath = path.join(box, "hold.mjs");
  fs.writeFileSync(holderPath, holderSrc);
  const holder = spawn(process.execPath, [holderPath, cfg, "2500"], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => holder.stdout.once("data", r));
  const r = await run(JUDGE, ["effort", "max"], { home: box, env: { FLASH_GOAL_JUDGE_STATE: cfg } });
  holder.kill();
  await new Promise((r2) => setTimeout(r2, 200));
  const litter = fs.readdirSync(box).filter((f) => f.endsWith(".tmp"));
  const onDisk = JSON.parse(fs.readFileSync(cfg, "utf8"));
  fs.rmSync(box, { recursive: true, force: true });
  assert.deepEqual(litter, [], `temp files left behind: ${litter.join(", ")}`);
  assert.equal(r.status, 0, `the save failed: ${r.stderr.split("\n").find((l) => /Error/.test(l)) || r.stderr.slice(0, 200)}`);
  assert.equal(onDisk.effort, "max", "the change was lost");
});

console.log(`goal judge round 2: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
process.exit(fail ? 1 : 0);
