#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * The judge must be swappable without touching Claude, and must never silently
 * fall back to Claude when DeepSeek was chosen.
 *
 *   J1  the config file decides: absent -> claude, "deepseek" -> deepseek
 *   J2  the DeepSeek path refuses clearly (no Claude call) when the engine's
 *       external API is off or the engine is down
 *   J3  the DeepSeek path reads the engine's answer and reports usage
 *   J4  the CLI honours the choice: --deepseek asks the engine, never :8771
 *   J5  goal-ask has no BOM (a BOM breaks the shebang and every judge call)
 *
 * Usage: node bridge/_proof_goal_judge_switch.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answered, fakeEngine, runNode } from "./_fake_engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

await check("J5 goal-ask has no BOM (the shebang must stay the first bytes)", () => {
  const raw = fs.readFileSync(path.join(HERE, "goal-ask.mjs"));
  assert.notEqual(raw[0], 0xef, "UTF-8 BOM present");
  assert.equal(raw[0], 0x23, "first byte is not '#'");
  assert.equal(raw[1], 0x21, "first bytes are not '#!'");
});

await check("J1 the chosen judge is read from the config, defaulting to claude", () => {
  // A sandbox state file: the owner's live state/goal-judge.json is never
  // read, deleted or rewritten by a proof (that is what bumped its `at`).
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-switch-"));
  const cfg = path.join(box, "goal-judge.json");
  const env = { ...process.env, FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1", FLASH_GO_ROOT: path.join(box, "no-accounts") };
  try {
    const show = spawnSync(process.execPath, [path.join(HERE, "goal-judge.mjs"), "show"], { encoding: "utf8", timeout: 60000, env });
    assert.equal(show.status, 0, show.stderr);
    assert.equal(JSON.parse(show.stdout).judge, "claude", "default is not claude");
    const set = spawnSync(process.execPath, [path.join(HERE, "goal-judge.mjs"), "deepseek"], { encoding: "utf8", timeout: 60000, env });
    assert.equal(set.status, 0, set.stderr);
    const show2 = spawnSync(process.execPath, [path.join(HERE, "goal-judge.mjs"), "show"], { encoding: "utf8", timeout: 60000, env });
    assert.equal(JSON.parse(show2.stdout).judge, "deepseek");
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
});

await check("J2 DeepSeek fails clearly with the external API off or the engine down, never via Claude", async () => {
  const { askDeepSeek } = await import(`./goal-ask.mjs?j2=${Date.now()}`);
  const off = await fakeEngine(({ res }) => answered(res, "should not be asked"), { external: { enabled: false, api_key: "switched-off-by-the-owner" } });
  try {
    const r = await askDeepSeek({ prompt: "x", engine: off.base });
    assert.equal(r.ok, false);
    assert.match(r.error, /external API is off/);
    assert.equal(off.asks.length, 0, "an ask was sent with the API off");
  } finally {
    await off.close();
  }
  const down = await askDeepSeek({ prompt: "x", engine: "http://127.0.0.1:9" });
  assert.equal(down.ok, false);
  assert.ok(!/8771/.test(String(down.error)), "the Claude transport was named");
});

await check("J3 the DeepSeek path reads the engine's answer and its usage", async () => {
  const e = await fakeEngine(({ res }) => answered(res, '{"met": true, "reason": "ok"}', { tokens: 321 }));
  try {
    const { askDeepSeek } = await import(`./goal-ask.mjs?j3=${Date.now()}`);
    const r = await askDeepSeek({ prompt: "x", engine: e.base });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.answer, '{"met": true, "reason": "ok"}');
    assert.equal(r.tokens, 321);
  } finally {
    await e.close();
  }
});

await check("J4 the CLI routes --deepseek to the engine, never to Claude", async () => {
  const e = await fakeEngine(({ res }) => answered(res, "CLI-DS"));
  try {
    const res = await runNode([path.join(HERE, "goal-ask.mjs"), "--deepseek"], {
      input: "Reply with exactly: CLI-DS",
      env: e.env,
    });
    assert.equal(res.status, 0, `exit ${res.status}: ${res.stderr.slice(0, 200)}`);
    assert.match(res.stdout, /CLI-DS/);
    assert.equal(e.asks.length, 1, "the engine was not asked");
    assert.ok(!/:8771/.test(res.stderr), "the Claude transport was used");
  } finally {
    await e.close();
  }
});

console.log(`goal judge switch: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
