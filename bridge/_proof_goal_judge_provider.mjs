#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * The judge provider path (goal-ask.mjs / goal-judge.mjs) must fail honestly and
 * never leak. Since 2026-12-14 the DeepSeek judge asks the engine's own route
 * policy (`/__byok-api__/api/routed-ask`) instead of looping accounts itself, so
 * a fake engine on loopback stands in for it; account routing is proved in the
 * engine's Rust tests (`ask_hops_accounts_like_a_chat...`).
 *
 *   P1  the model id, effort and token cap reach the engine; an unknown effort
 *       is refused before any request
 *   P2  the engine's key, or a key an error echoes back, never reaches output
 *   P3  a 200 with empty text is a FAILURE with a reason
 *   P4  the answering row's name is reported (the picker's own name)
 *   P5  the engine's "every account cooling" refusal sets allQuota; any other
 *       refusal does not
 *   P6  the whole judge is bounded by the hook's own timeout, and the engine is
 *       told how long it may hold
 *   P7  the judge reads no engine database and makes no copy
 *   P8  goal-judge: effort validation, a corrupt config, extra fields, atomic saves
 *   P9  the --probe succeeds only when the answer parses as a verdict
 *   P10 the external API being off is a clear failure, with no ask sent
 *
 * Usage: node bridge/_proof_goal_judge_provider.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_KEY, answered, fakeClaudeModels, fakeEngine, refused } from "./_fake_engine.mjs";

process.env.FLASH_CLAUDE_MODELS_SNAPSHOT = fakeClaudeModels();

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

function run(script, args, { env = {}, input = "", timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "judge-proof-home-"));
    const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, USERPROFILE: home, HOME: home, ...env }, windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.on("close", (status) => {
      clearTimeout(timer);
      const after = fs.readdirSync(home);
      fs.rmSync(home, { recursive: true, force: true });
      resolve({ status, stdout, stderr, ms: Date.now() - started, homeAfter: after });
    });
    child.stdin.end(input);
  });
}

const VERDICT = '{"met": true, "impossible": false, "reason": "probe"}';

// P1: what reaches the engine.
{
  const e = await fakeEngine(({ res }) => answered(res, "JUDGE-OK"));
  await checkAsync("P1 the model id and effort reach the engine with its key, and NO output cap", async () => {
    const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--effort", "max"], { input: "hi", env: { ...e.env, FLASH_GOAL_MAX_TOKENS: "321" } });
    assert.equal(r.status, 0, r.stderr);
    const sent = e.asks.at(-1);
    assert.equal(sent.body.model, "deepseek-v4.1-flash");
    assert.equal(sent.body.effort, "max");
    // Owner 2026-12-19: "There should be no cap". A fixed 1,500 let DeepSeek
    // spend it all thinking and answer nothing; not even an env var brings it back.
    assert.equal("max_tokens" in sent.body, false, `the judge sent a cap: ${sent.body.max_tokens}`);
    assert.equal(sent.body.prompt, "hi");
    assert.equal(sent.auth, `Bearer ${ENGINE_KEY}`);
  });
  await checkAsync("P1 an unknown effort is refused with no request sent", async () => {
    const before = e.asks.length;
    const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash", "--effort", "medium"], { input: "hi", env: e.env });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /effort must be one of off \| low \| high \| max/);
    assert.equal(e.asks.length, before, "a refused effort still spent a request");
  });
  await e.close();
}

// P2: no secret in any output.
await checkAsync("P2 an error that echoes a provider key or the engine key does not leak either", async () => {
  const e = await fakeEngine(({ res }) => refused(res, `OpenAI Chat 401: Incorrect API key provided: ${SECRET} (engine ${ENGINE_KEY})`));
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash"], { input: "hi", env: e.env });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 2);
  assert.ok(!out.includes(SECRET), "the provider key reached output");
  assert.ok(!out.includes(ENGINE_KEY), "the engine key reached output");
  await e.close();
});

// P3: an empty answer is a failure.
await checkAsync("P3 an empty answer is a failure that says why", async () => {
  const e = await fakeEngine(({ res }) => answered(res, "   "));
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash"], { input: "hi", env: e.env });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "", "an empty answer was printed as a success");
  assert.match(r.stderr, /empty answer/);
  await e.close();
});

// P4: the row that answered is named by its picker name.
await checkAsync("P4 the answering row's picker name is what the judge reports", async () => {
  const e = await fakeEngine(({ res }) => answered(res, VERDICT, { label: "DeepSeek V4.1 Flash 1214" }));
  const { askDeepSeek } = await import(`./goal-ask.mjs?p4=${Date.now()}`);
  const res = await askDeepSeek({ prompt: "x", engine: e.base });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.row, "DeepSeek V4.1 Flash 1214");
  assert.equal(res.tokens, 7);
  await e.close();
});

// P5: the quota contract the hook relies on.
await checkAsync("P5 'every account cooling' sets allQuota; a single refusal does not", async () => {
  const e = await fakeEngine(({ res, n }) => (n === 1
    ? refused(res, "no configured route can serve this request: DeepSeek V4.1 Flash 1214 cooling until 12/17 10:46", { allCooling: true })
    : refused(res, "OpenAI Chat 402 Payment Required: Your OpenCode Go limit is used up")));
  const { askDeepSeek } = await import(`./goal-ask.mjs?p5=${Date.now()}`);
  const all = await askDeepSeek({ prompt: "x", engine: e.base });
  assert.equal(all.ok, false);
  assert.equal(all.allQuota, true, "every account cooling must read as the provider being out");
  assert.match(all.error, /cooling until/);
  const one = await askDeepSeek({ prompt: "x", engine: e.base });
  assert.equal(one.allQuota, false, "one refusal is not the whole provider");
  await e.close();
});
await checkAsync("P5 the hook pauses on 'every account cooling' and never on a lone refusal", async () => {
  const e = await fakeEngine(({ res, n }) => (n === 1
    ? refused(res, "no configured route can serve this request: DeepSeek V4.1 Flash 1214 cooling until 12/17 10:46. Your OpenCode Go limit is used up", { allCooling: true })
    : refused(res, "OpenAI Chat 402 Payment Required: Your OpenCode Go limit is used up")));
  const r1 = await run(ASK, ["--deepseek"], { input: "x", env: e.env });
  const r2 = await run(ASK, ["--deepseek"], { input: "x", env: e.env });
  const verdict = (r) => JSON.parse(/goal-ask verdict: (\{[^\n]*\})/.exec(r.stderr)[1]);
  assert.equal(verdict(r1).allQuota, true);
  assert.equal(verdict(r2).allQuota, false);
  await e.close();
});

// P6: bounded by the hook's own timeout.
await checkAsync("P6 a hanging engine is abandoned before the hook's timeout, and told how long it may hold", async () => {
  const e = await fakeEngine(({ hold }) => hold());
  const r = await run(ASK, ["--deepseek", "--model", "deepseek-v4.1-flash"], { input: "hi", env: { ...e.env, FLASH_GOAL_JUDGE_TIMEOUT_MS: "4000" } });
  assert.equal(r.status, 2, "a bounded judge fails instead of hanging");
  assert.ok(r.ms < 4000, `the judge ran ${r.ms} ms past its 4000 ms budget`);
  const holdMs = e.asks.at(-1).body.hold_ms;
  assert.ok(Number.isInteger(holdMs) && holdMs >= 0 && holdMs < 4000, `the engine's hold must end inside the judge's budget, got ${holdMs}`);
  await e.close();
});

// P7: no database, no copy.
await checkAsync("P7 the judge opens no engine database and leaves nothing in its home", async () => {
  const src = fs.readFileSync(ASK, "utf8");
  assert.ok(!/node:sqlite|DatabaseSync|cursor-byok\.db/.test(src), "goal-ask still reads the engine database");
  assert.ok(!/goal-quota-memory/.test(src), "goal-ask still keeps its own quota memory");
  const e = await fakeEngine(({ res }) => answered(res, VERDICT));
  const r = await run(ASK, ["--deepseek"], { input: "hi", env: e.env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.homeAfter, [], `the judge wrote into its home: ${r.homeAfter.join(",")}`);
  await e.close();
});

// P8: config and CLI behaviour, driven through the real CLI on a temp state file.
{
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-proof-cli-"));
  const cfg = path.join(box, "goal-judge.json");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1" };
  const cli = (args) => run(JUDGE, args, { env });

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
  const probeWith = async (text) => {
    const e = await fakeEngine(({ res }) => answered(res, text));
    const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-proof-probe-"));
    const cfg = path.join(box, "goal-judge.json");
    fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }));
    const r = await run(JUDGE, ["--probe"], { env: { ...e.env, FLASH_GOAL_JUDGE_STATE: cfg } });
    await e.close();
    fs.rmSync(box, { recursive: true, force: true });
    return r;
  };
  await checkAsync("P9 --probe succeeds only on a real verdict, and names the row", async () => {
    const r = await probeWith(VERDICT);
    assert.equal(r.status, 0, `probe failed: ${r.stdout}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.row, "DeepSeek V4.1 Flash 1214");
  });
  await checkAsync("P9 --probe fails when the answer is not a verdict", async () => {
    const r = await probeWith("JUDGE-OK");
    assert.equal(r.status, 1, "a non-verdict probe reported success");
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.match(j.why, /not with a verdict/);
  });
}

// P10: external API off.
await checkAsync("P10 the external API being off fails clearly and sends no ask", async () => {
  const e = await fakeEngine(({ res }) => answered(res, VERDICT), { external: { enabled: false, api_key: ENGINE_KEY } });
  const r = await run(ASK, ["--deepseek"], { input: "hi", env: e.env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /external API is off/);
  assert.equal(e.asks.length, 0, "an ask was sent with the API off");
  await e.close();
});

console.log(`goal judge provider: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
process.exit(fail ? 1 : 0);
