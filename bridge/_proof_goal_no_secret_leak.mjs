#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The security requirement nobody else owns end to end: an API key must never
 * appear in anything the goal system records or prints. `lastReason` is shown in
 * `goal.mjs status`, copied into the event log, and fed back to the judge, so a key
 * in an error string would leak to disk, to the UI, and to a language model.
 *
 * Since 2026-12-14 the judge holds one key, the engine's external-API key; the
 * provider keys never leave the engine (which redacts them itself, Rust-tested).
 * Every failure mode is forced against a fake engine that echoes the key it was
 * given, and the whole output surface is then searched for it.
 *
 *   K1  a successful call never returns the key
 *   K2  a 429/502 refusal that echoes the key never puts it in the error
 *   K3  a network failure never puts the key in the error
 *   K4  a garbage body never puts the key in the error
 *   K5  the goal record and event log never contain the key after a failure
 *   K6  the config reader reports only booleans, never the key
 *
 * Usage: node bridge/_proof_goal_no_secret_leak.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answered, fakeEngine, refused, runNode } from "./_fake_engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "sk-PROOF-leak-canary-0123456789abcdef";

let mode = "ok";
const e = await fakeEngine(({ res, auth }) => {
  if (mode === "ok") return answered(res, '{"met": true, "reason": "done"}');
  if (mode === "quota") return refused(res, `no configured route can serve this request (${auth})`, { allCooling: true });
  if (mode === "boom") return refused(res, `upstream exploded for ${auth}`);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(`<html>not json ${auth}</html>`);
}, { external: { enabled: true, api_key: SECRET } });

process.env.FLASH_GOAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "leak-proof-"));
process.env.FLASH_GOAL_CHECKS_DIR = path.join(process.env.FLASH_GOAL_DIR, "checks");
process.env.FLASH_GOAL_ROOT = path.dirname(process.env.FLASH_GOAL_DIR);
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (err) { fail += 1; console.log(`FAIL ${name}: ${err.message}`); }
};
const leaks = (value) => JSON.stringify(value ?? "").includes(SECRET);

async function callViaCli(env = e.env) {
  const res = await runNode([path.join(HERE, "goal-ask.mjs"), "--deepseek"], { input: "Reply with JSON", env });
  return { out: res.stdout, err: res.stderr, status: res.status };
}

await check("K1 a successful call never returns the key", async () => {
  mode = "ok";
  const r = await callViaCli();
  assert.equal(r.status, 0, r.err);
  assert.ok(!leaks(r.out) && !leaks(r.err), "the key appeared in a successful call's output");
});

await check("K2 a refusal that echoes the key never puts it in the error", async () => {
  for (const m of ["quota", "boom"]) {
    mode = m;
    const r = await callViaCli();
    assert.equal(r.status, 2, `${m}: ${r.err}`);
    assert.ok(!leaks(r.out) && !leaks(r.err), `the key leaked on a "${m}" response`);
  }
});

await check("K3 a network failure never puts the key in the error", async () => {
  const r = await callViaCli({ FLASH_GOAL_DS_PORT: "9" });
  assert.notEqual(r.status, 0);
  assert.ok(!leaks(`${r.out}${r.err}`), "the key leaked from a network error");
});

await check("K4 a garbage body never puts the key in the error", async () => {
  mode = "garbage";
  const r = await callViaCli();
  assert.equal(r.status, 2);
  assert.ok(!leaks(r.out) && !leaks(r.err), "the key leaked from a garbage body");
});

await check("K5 the goal record and event log never contain the key after a failure", () => {
  g.startGoal("leak-chat", "an objective", { global: true });
  g.bindGoal("leak-chat");
  g.recordFailure("leak-chat", `provider said Bearer ${SECRET}`);
  const found = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (fs.readFileSync(full, "utf8").includes(SECRET)) found.push(path.relative(process.env.FLASH_GOAL_DIR, full));
    }
  })(process.env.FLASH_GOAL_DIR);
  assert.deepEqual(found, [], `the key reached: ${found.join(", ")}`);
});

await check("K6 the config reader reports only booleans, never the key", async () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "leak-proof-cfg-"));
  const res = await runNode([path.join(HERE, "goal-judge.mjs"), "show"], {
    env: { ...e.env, FLASH_GOAL_JUDGE_STATE: path.join(box, "goal-judge.json") },
  });
  fs.rmSync(box, { recursive: true, force: true });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!leaks(res.stdout) && !leaks(res.stderr), "goal-judge show printed a key");
  assert.equal(JSON.parse(res.stdout).engineExternalApi.hasKey, true);
});

await e.close();
fs.rmSync(process.env.FLASH_GOAL_DIR, { recursive: true, force: true });
console.log(`goal no-secret-leak: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
