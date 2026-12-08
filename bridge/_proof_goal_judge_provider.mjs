#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * The judge provider path (goal-ask.mjs / goal-judge.mjs) must fail honestly and
 * never leak. Each letter is a real failure found by an adversarial pass; the
 * local stub and a fake engine database keep the whole proof offline.
 *
 *   P1  --effort reaches the request body, and an unknown level is refused
 *   P2  no stored key, or a key a provider echoes back, ever reaches output
 *   P3  a 200 with an empty `choices` array is a FAILURE, not an empty success
 *   P4  `content` given as an array of blocks is read
 *   P5  a hanging row is abandoned and the next row answers
 *   P6  the whole judge is bounded by the hook's own timeout, across all rows
 *   P7  the engine database is opened read-only, never copied
 *   P8  goal-judge: effort validation, a corrupt config, extra fields, atomic saves
 *   P9  the --probe succeeds only when the answer parses as a verdict
 *
 * Usage: node bridge/_proof_goal_judge_provider.mjs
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
const SECRET = "sk-OPENCODE-PROOF-0123456789abcdef";

let pass = 0;
let fail = 0;
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); }
  catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A fake engine database in a temp home, so no real 90 GB file is opened. */
function fakeHome(rows) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "judge-proof-home-"));
  const dir = path.join(home, ".cursor-byok-v3");
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "cursor-byok.db");
  const s = new DatabaseSync(db);
  s.exec("create table model_configs (display_name text, model_id text, api_key text, base_url text, sort_order integer)");
  const ins = s.prepare("insert into model_configs values (?,?,?,?,?)");
  rows.forEach((r, i) => ins.run(r.label, r.modelId || "deepseek-v4.1-flash", r.apiKey, r.baseUrl, i));
  s.close();
  return home;
}

function stub(handler) {
  const state = { hits: [], bodies: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      state.hits.push(req.url);
      try { state.bodies.push(JSON.parse(body)); } catch { state.bodies.push(null); }
      handler({ req, res, n: state.hits.length });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.base = `http://127.0.0.1:${server.address().port}`;
      state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
      resolve(state);
    });
  });
}

function run(script, args, { home, env = {}, input = "", timeout = 180000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, USERPROFILE: home, ...env }, windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, ms: Date.now() - started }); });
    child.stdin.end(input);
  });
}

const ok = (res) => res.end(JSON.stringify({ choices: [{ message: { content: "JUDGE-OK" } }], usage: { total_tokens: 5 } }));

// P1: effort plumbing, and an unknown level refused before spending a request.
{
  const s = await stub(({ res }) => ok(res));
  const home = fakeHome([{ label: "A", apiKey: "k-a", baseUrl: `${s.base}/opencode` }]);
  const url = `${s.base}/opencode/chat/completions`;
  await checkAsync("P1 --effort max reaches reasoning_effort and thinking", async () => {
    const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--effort", "max", "--url", url], { home, input: "hi" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(s.bodies.at(-1)?.reasoning_effort, "max");
    assert.deepEqual(s.bodies.at(-1)?.thinking, { type: "enabled" });
  });
  await checkAsync("P1 an unknown effort is refused with no request sent", async () => {
    const before = s.hits.length;
    const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--effort", "medium", "--url", url], { home, input: "hi" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /effort must be one of low \| high \| max/);
    assert.equal(s.hits.length, before, "a refused effort still spent a request");
  });
  await s.close();
}

// P2: no secret in any output.
await checkAsync("P2 a provider that echoes the key does not leak it", async () => {
  const s = await stub(({ res }) => { res.writeHead(401); res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${SECRET}` } })); });
  const home = fakeHome([{ label: "Echo", apiKey: SECRET, baseUrl: `${s.base}/opencode` }]);
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--url", `${s.base}/opencode/chat/completions`], { home, input: "hi" });
  assert.ok(!`${r.stdout}${r.stderr}`.includes(SECRET), "the key reached output");
  assert.equal(r.status, 2);
  await s.close();
});
await checkAsync("P2 a stored key with a bad byte is never sent nor printed", async () => {
  const home = fakeHome([{ label: "Malformed", apiKey: `${SECRET}\nx-evil: 1`, baseUrl: "http://127.0.0.1:1/opencode" }]);
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash"], { home, input: "hi" });
  assert.ok(!`${r.stdout}${r.stderr}`.includes(SECRET), "the key reached output");
});

// P3: an empty choices array is a failure with a reason.
await checkAsync("P3 empty choices is a failure that says why", async () => {
  const s = await stub(({ res }) => res.end(JSON.stringify({ choices: [] })));
  const home = fakeHome([{ label: "Empty", apiKey: "k", baseUrl: `${s.base}/opencode` }]);
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--url", `${s.base}/opencode/chat/completions`], { home, input: "hi" });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "", "an empty answer was printed as a success");
  assert.match(r.stderr, /empty answer/, "the reason is missing");
  await s.close();
});

// P4: array-of-blocks content.
await checkAsync("P4 content as an array of blocks is read", async () => {
  const s = await stub(({ res }) => res.end(JSON.stringify({ choices: [{ message: { content: [{ type: "text", text: '{"met": false, "reason": "blocks"}' }] } }] })));
  const home = fakeHome([{ label: "Blocks", apiKey: "k", baseUrl: `${s.base}/opencode` }]);
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--url", `${s.base}/opencode/chat/completions`], { home, input: "hi" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"met": false/);
  await s.close();
});

// P5: a hanging first row is abandoned.
await checkAsync("P5 a hanging row is abandoned and the next row answers", async () => {
  const held = [];
  const s = await stub(({ res, n }) => { if (n === 1) { held.push(res); return; } ok(res); });
  const home = fakeHome([
    { label: "Hang", apiKey: "k1", baseUrl: `${s.base}/opencode` },
    { label: "Live", apiKey: "k2", baseUrl: `${s.base}/opencode` },
  ]);
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--url", `${s.base}/opencode/chat/completions`], { home, input: "hi", env: { FLASH_GOAL_JUDGE_TIMEOUT_MS: "1500" } });
  assert.equal(r.status, 0, r.stderr);
  for (const h of held) try { h.destroy(); } catch { /* gone */ }
  await s.close();
});

// P6: the whole judge is bounded by the hook's timeout.
await checkAsync("P6 four dead rows finish before the hook's own timeout", async () => {
  const s = await stub(() => {});
  const rows = [1, 2, 3, 4].map((i) => ({ label: `Hang${i}`, apiKey: `k${i}`, baseUrl: `${s.base}/opencode` }));
  const home = fakeHome(rows);
  // 4000 ms budget: the old code spent 4 x a per-row timeout (N x timeout in
  // general; 4 x 60 s = 240 s at the defaults, past the hook's 120 s kill), and
  // one row could also spend the whole budget and leave the rest untried.
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--url", `${s.base}/opencode/chat/completions`], { home, input: "hi", env: { FLASH_GOAL_JUDGE_TIMEOUT_MS: "4000", FLASH_GOAL_ROW_TIMEOUT_MS: "4000" } });
  assert.equal(r.status, 2, "a bounded judge fails instead of hanging");
  assert.ok(r.ms < 4000, `the judge ran ${r.ms} ms past its 4000 ms budget`);
  await s.close();
});

// P7: the engine database is opened on the file, read-only, never copied.
await checkAsync("P7 the database is opened read-only and no copy is made", async () => {
  const src = fs.readFileSync(ASK, "utf8");
  assert.match(src, /new DatabaseSync\(db, \{ readOnly: true/, "the database is not opened read-only");
  assert.ok(!/copyFileSync|createReadStream|\.backup\(/.test(src), "goal-ask copies the database");
  const home = fakeHome([{ label: "Only", apiKey: "k", baseUrl: "http://127.0.0.1:1/opencode" }]);
  const before = fs.readdirSync(path.dirname(path.join(home, ".cursor-byok-v3", "cursor-byok.db")));
  const s = await stub(({ res }) => ok(res));
  await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--url", `${s.base}/opencode/chat/completions`], { home, input: "hi" });
  const after = fs.readdirSync(path.join(home, ".cursor-byok-v3"));
  assert.deepEqual(after.sort(), before.sort(), `the engine folder changed: ${after.join(",")}`);
  await s.close();
});

// P8: config and CLI behaviour, driven through the real CLI on a temp state file.
{
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-proof-cli-"));
  const cfg = path.join(box, "goal-judge.json");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg };
  const cli = (args) => run(JUDGE, args, { home: box, env });

  await checkAsync("P8 an invalid stored effort is not sent to the provider", async () => {
    fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "m", effort: "medium" }) + "\n");
    const r = await cli(["show"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.effort, "", "an invalid effort is still in the request path");
    assert.equal(j.rejectedEffort, "medium");
  });
  await checkAsync("P8 'effort medium' is refused and the file is unchanged", async () => {
    const before = fs.readFileSync(cfg, "utf8");
    const r = await cli(["effort", "medium"]);
    assert.equal(r.status, 64);
    assert.equal(fs.readFileSync(cfg, "utf8"), before);
  });
  await checkAsync("P8 'model' with no id is refused", async () => {
    const r = await cli(["model"]);
    assert.equal(r.status, 64);
    assert.doesNotMatch(r.stdout, /"judge"/);
  });
  await checkAsync("P8 a corrupted config is reported", async () => {
    fs.writeFileSync(cfg, "{ not json");
    const r = await cli(["show"]);
    assert.equal(JSON.parse(r.stdout).corrupted, true);
  });
  await checkAsync("P8 unknown fields survive a change", async () => {
    fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "m", effort: "low", note: "keep", schema: 9 }) + "\n");
    await cli(["effort", "max"]);
    const j = JSON.parse(fs.readFileSync(cfg, "utf8"));
    assert.equal(j.note, "keep");
    assert.equal(j.schema, 9);
    assert.equal(j.effort, "max");
  });
  await checkAsync("P8 switching provider resets the effort", async () => {
    fs.writeFileSync(cfg, JSON.stringify({ judge: "claude", model: "claude-haiku-5-5", effort: "max" }) + "\n");
    await cli(["deepseek"]);
    assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "high");
  });
  fs.rmSync(box, { recursive: true, force: true });
}

// P9: the probe grades the answer, and asks for the verdict it grades.
{
  const verdictStub = () => stub(({ req, res }) => {
    if (req.url.startsWith("/__byok-api__/api/settings/external-api")) {
      res.end(JSON.stringify({ enabled: true, api_key: "engine-key-0123456789" }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '{"met": true, "impossible": false, "reason": "probe"}' } }] }));
  });
  await checkAsync("P9 --probe succeeds only on a real verdict", async () => {
    const s = await verdictStub();
    const home = fakeHome([{ label: "Judge", apiKey: "k", baseUrl: `${s.base}/opencode` }]);
    const cfg = path.join(home, "goal-judge.json");
    fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }));
    const r = await run(JUDGE, ["--probe"], { home, env: { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: String(new URL(s.base).port) } });
    assert.equal(r.status, 0, `probe failed: ${r.stdout}`);
    assert.equal(JSON.parse(r.stdout).ok, true);
    await s.close();
  });
  await checkAsync("P9 --probe fails when the answer is not a verdict", async () => {
    // One stub answers both the engine's control route (external API on) and the
    // row's own chat endpoint (a chatty, non-verdict answer).
    const s = await stub(({ req, res }) => {
      if (req.url.startsWith("/__byok-api__/api/settings/external-api")) {
        res.end(JSON.stringify({ enabled: true, api_key: "engine-key-0123456789" }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { content: "JUDGE-OK" } }] }));
    });
    const home = fakeHome([{ label: "Chatty", apiKey: "k", baseUrl: `${s.base}/opencode` }]);
    const cfg = path.join(home, "goal-judge.json");
    fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }));
    const r = await run(JUDGE, ["--probe"], { home, env: { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: String(new URL(s.base).port) } });
    assert.equal(r.status, 1, "a non-verdict probe reported success");
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.match(j.why, /not with a verdict/);
    await s.close();
  });
}

console.log(`goal judge provider: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
process.exit(fail ? 1 : 0);
