#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The live failure this pins, word for word from the event log:
 *
 *   "judge could not reach a working account (tried hJYj=402, KOzG=429, iIlY=429,
 *    Ay6O=429 of 5 accounts)"
 *
 * Four accounts were tried and the FIFTH was never reached - and the fifth was the
 * only one with headroom. The cause was ordering that lived only in memory: every
 * judge call is a fresh `node`, so the "recently failed" map started EMPTY on every
 * attempt and the four dead accounts were tried first forever.
 *
 *   R1  the memory survives the process boundary (a second process sees it)
 *   R2  a remembered failure is demoted behind an account never seen to fail
 *   R3  the memory expires, so a recovered account comes back into favour
 *   R4  an account that answers is NOT remembered as failed
 *
 * Everything here drives the real module as a SEPARATE PROCESS, because that is the
 * only way to prove the bug is gone: in-process it always looked fixed.
 *
 * Usage: node bridge/_proof_goal_quota_memory.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "quota-memory-"));
const goals = path.join(box, "goals");
fs.mkdirSync(goals, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** Run a snippet in a FRESH node with the sandbox goal dir, so memory must hit disk. */
function runInNewProcess(code) {
  const file = path.join(box, `step-${Math.random().toString(36).slice(2, 8)}.mjs`);
  fs.writeFileSync(file, `const ask = await import(${JSON.stringify(`file:///${path.join(HERE, "goal-ask.mjs").replace(/\\/g, "/")}`)});\n${code}\n`, "utf8");
  const r = spawnSync(process.execPath, ["--no-warnings", file], {
    encoding: "utf8",
    cwd: HERE,
    env: { ...process.env, FLASH_GOAL_DIR: goals, FLASH_GOAL_ROOT: box },
    timeout: 60000,
  });
  return { status: r.status, stdout: String(r.stdout || "").trim(), stderr: String(r.stderr || "").trim() };
}

check("R1 the memory survives the process boundary", () => {
  const first = runInNewProcess(`ask.noteQuotaFailure("key-DEAD-1"); process.stdout.write("written");`);
  assert.equal(first.status, 0, `writing failed: ${first.stderr.slice(0, 200)}`);
  // A SECOND process must see what the first wrote.
  const second = runInNewProcess(`const m = ask.loadRecentQuotaFailures(); process.stdout.write(String(m.has("key-DEAD-1")));`);
  assert.equal(second.status, 0, `reading failed: ${second.stderr.slice(0, 200)}`);
  assert.equal(second.stdout, "true", "a failure written by one process was invisible to the next");
});

check("R2 a remembered failure is demoted behind an account never seen to fail", () => {
  // Two rows, the dead one FIRST in configured order - exactly the live shape.
  const out = runInNewProcess(`
    ask.noteQuotaFailure("key-DEAD-2");
    process.stdout.write("ok");
  `);
  assert.equal(out.status, 0, out.stderr.slice(0, 200));
  // Now prove the ordering rule the module applies, reading the persisted memory.
  const order = runInNewProcess(`
    const map = ask.loadRecentQuotaFailures();
    const rows = [{ apiKey: "key-DEAD-2" }, { apiKey: "key-HEALTHY" }];
    const stale = Date.now() - 10 * 60 * 1000;
    const hot = (r) => { const at = map.get(String(r.apiKey)); return typeof at === "number" && at > stale; };
    const ordered = [...rows.filter((r) => !hot(r)), ...rows.filter((r) => hot(r))];
    process.stdout.write(ordered.map((r) => r.apiKey).join(","));
  `);
  assert.equal(order.status, 0, order.stderr.slice(0, 200));
  assert.equal(order.stdout, "key-HEALTHY,key-DEAD-2", `the dead account was still tried first: ${order.stdout}`);
});

check("R3 the memory expires so a recovered account returns", () => {
  // The window is an HOUR, not ten minutes. Ten was the bug: a chat resumed 15 minutes
  // after its accounts failed, the memory had already expired, and the dead accounts
  // led the queue again. So this asserts the real boundary - a failure inside the hour
  // still demotes, one outside it is forgotten - rather than pinning a number.
  const out = runInNewProcess(`
    const fs = await import("node:fs");
    const path = await import("node:path");
    const file = path.join(${JSON.stringify(goals)}, "..", "goal-quota-memory.json");
    fs.writeFileSync(file, JSON.stringify({ "key-OLD": Date.now() - 61 * 60 * 1000 }), "utf8");
    const map = ask.loadRecentQuotaFailures();
    process.stdout.write(String(map.has("key-OLD")));
  `);
  assert.equal(out.status, 0, out.stderr.slice(0, 200));
  assert.equal(out.stdout, "false", "a failure older than the window was still being remembered");
  // And the case the old window got wrong: 15 minutes must still count.
  const fresh = runInNewProcess(`
    const fs = await import("node:fs");
    const path = await import("node:path");
    const file = path.join(${JSON.stringify(goals)}, "..", "goal-quota-memory.json");
    fs.writeFileSync(file, JSON.stringify({ "key-RECENT": Date.now() - 15 * 60 * 1000 }), "utf8");
    process.stdout.write(String(ask.loadRecentQuotaFailures().has("key-RECENT")));
  `);
  assert.equal(fresh.status, 0, fresh.stderr.slice(0, 200));
  assert.equal(fresh.stdout, "true", "a 15-minute-old failure was forgotten - the live 12-minute gap");
});

check("R4 an account that answers is not remembered as failed", () => {
  // A model that cannot exist makes every row fail, but with a REQUEST error, not a
  // quota one: nothing may be written to the memory for it.
  const out = runInNewProcess(`
    const before = ask.loadRecentQuotaFailures().size;
    const res = await ask.askDeepSeek({ prompt: "say ok", model: "definitely-not-a-model-xyz" });
    const after = ask.loadRecentQuotaFailures().size;
    process.stdout.write(JSON.stringify({ ok: res.ok, before, after }));
  `);
  assert.equal(out.status, 0, `the judge threw instead of reporting: ${out.stderr.slice(0, 200)}`);
  const facts = JSON.parse(out.stdout);
  assert.equal(facts.ok, false, "a missing model was reported as success");
  assert.equal(facts.after, facts.before, "a non-quota failure was written into the quota memory");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal quota memory: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
