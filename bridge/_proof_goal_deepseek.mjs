#!/usr/bin/env node
/**
 * @proof-kind switch
 *
 * The DeepSeek judge asks the engine's own route policy, so it gets the same
 * account chain, cooldowns and hand-over a chat turn gets (owner, 2026-12-14:
 * "if we make a change in 1 thing, they all get the same update").
 *
 *   D1  offline: the judge sends exactly one ask to the engine's routed-ask
 *       route and reads the answer and the row that gave it
 *   D2  offline: the judge source contains no account loop of its own
 *   D3  live: the real engine answers a verdict, naming a picker row; runs only
 *       outside the suite's network guard and spends one small request
 *
 * Usage: node bridge/_proof_goal_deepseek.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answered, fakeEngine } from "./_fake_engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

await check("D1 one ask to the engine, and the answering row is reported", async () => {
  const e = await fakeEngine(({ res }) => answered(res, "DS-PROOF", { label: "DeepSeek V4.1 Flash 1214" }));
  try {
    const { askDeepSeek } = await import(`./goal-ask.mjs?d1=${Date.now()}`);
    const res = await askDeepSeek({ prompt: "Reply with exactly: DS-PROOF", effort: "high", engine: e.base });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.answer, "DS-PROOF");
    assert.equal(res.row, "DeepSeek V4.1 Flash 1214");
    assert.equal(e.asks.length, 1);
    assert.equal(e.asks[0].body.effort, "high");
  } finally {
    await e.close();
  }
});

await check("D2 goal-ask has no account loop of its own", async () => {
  const src = fs.readFileSync(path.join(HERE, "goal-ask.mjs"), "utf8");
  for (const forbidden of ["model_configs", "x-opencode-session", "goal-quota-memory", "DatabaseSync"]) {
    assert.ok(!src.includes(forbidden), `goal-ask still contains ${forbidden}`);
  }
});

await (async () => {
  if (process.env.FLASH_GOAL_SKIP_LIVE === "1") {
    console.log("SKIP D3 live probe disabled by FLASH_GOAL_SKIP_LIVE");
    return;
  }
  const { askDeepSeek } = await import(`./goal-ask.mjs?d3=${Date.now()}`);
  const res = await askDeepSeek({ prompt: 'Reply with one JSON object and nothing else: {"met": true, "impossible": false, "reason": "DS-PROOF"}', effort: "high" });
  if (res.ok && /DS-PROOF/i.test(res.answer)) { pass += 1; console.log(`PASS D3 live: answered by ${res.row} (${res.tokens} tokens, effort ${res.effort})`); return; }
  if (/FLASH_NET_GUARD/.test(String(res.error))) {
    console.log("SKIP D3 live probe cannot run under the suite's network guard (run this proof alone for the live check)");
    return;
  }
  fail += 1;
  console.log(`FAIL D3 live: ${res.error}`);
})();

console.log(`goal deepseek: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
