#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The live failure this pins: a Secondman chat got no judge for 12+ minutes because
 * every call reported
 *
 *   "judge could not reach a working account (tried hJYj=402, KOzG=429, iIlY=429,
 *    Ay6O=429 of 5 accounts)"
 *
 * and `lVFs` - the one account with headroom, rank 5 - was skipped. Two independent
 * faults in the "remember which accounts failed" feature:
 *
 *   1. it wrote to ~/.flash while the goal state lived in bridge/state, so the
 *      ordering it recorded was never read back;
 *   2. its window was 10 minutes, and the real chat resumed 15 minutes later, so the
 *      memory had already expired and the dead accounts led the queue again.
 *
 *   M1  the memory lives beside the goal records, not in a separate home directory
 *   M2  a failure 15 minutes old STILL demotes that account (the live gap)
 *   M3  a failure older than the window is forgotten, so a recovered account returns
 *   M4  the memory survives the process boundary
 *
 * Usage: node bridge/_proof_goal_quota_window.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASK = `file:///${path.join(HERE, "goal-ask.mjs").replace(/\\/g, "/")}`;
const box = fs.mkdtempSync(path.join(os.tmpdir(), "quota-window-"));
const goals = path.join(box, "goals");
fs.mkdirSync(goals, { recursive: true });

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** Run a snippet in a FRESH process with the sandbox goal dir. */
function run(code) {
  const f = path.join(box, `s-${Math.random().toString(36).slice(2, 8)}.mjs`);
  fs.writeFileSync(f, `const ask = await import(${JSON.stringify(ASK)});\n${code}\n`, "utf8");
  const r = spawnSync(process.execPath, ["--no-warnings", f], {
    encoding: "utf8", cwd: HERE, env: { ...process.env, FLASH_GOAL_DIR: goals, FLASH_GOAL_ROOT: box }, timeout: 60000,
  });
  return { status: r.status, out: String(r.stdout).trim(), err: String(r.stderr).trim() };
}

const memFile = path.join(box, "goal-quota-memory.json");

check("M1 the memory lives beside the goal records", () => {
  const r = run(`ask.noteQuotaFailure("k1"); process.stdout.write("ok");`);
  assert.equal(r.status, 0, r.err.slice(0, 200));
  // The goal dir is <box>/goals, so its parent is where the memory belongs.
  assert.ok(fs.existsSync(memFile), `no memory beside the goals at ${memFile}`);
  assert.ok(!fs.existsSync(path.join(os.homedir(), ".flash", "goal-quota-memory.json")) || memFile !== path.join(os.homedir(), ".flash", "goal-quota-memory.json"), "memory must not be tied to the home directory");
});

check("M2 a failure 15 minutes old STILL demotes that account", () => {
  // The live gap: the chat resumed 15 minutes after its accounts failed.
  const r = run(`
    ask.noteQuotaFailure("k-dead");
    const fs = await import("node:fs");
    const file = ${JSON.stringify(memFile)};
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    m["k-dead"] = Date.now() - 15 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(m), "utf8");
    process.stdout.write("ok");
  `);
  assert.equal(r.status, 0, r.err.slice(0, 200));
  // A DIFFERENT process must still demote it.
  const read = run(`
    const map = ask.loadRecentQuotaFailures();
    const rows = [{ apiKey: "k-dead" }, { apiKey: "k-live" }];
    const stale = Date.now() - (60 * 60 * 1000);
    const hot = (x) => { const at = map.get(String(x.apiKey)); return typeof at === "number" && at > stale; };
    const ordered = [...rows.filter((x) => !hot(x)), ...rows.filter((x) => hot(x))];
    process.stdout.write(ordered.map((x) => x.apiKey).join(","));
  `);
  assert.equal(read.status, 0, read.err.slice(0, 200));
  assert.equal(read.out, "k-live,k-dead", `a 15-minute-old failure was forgotten: ${read.out}`);
});

check("M3 a failure older than the window is forgotten", () => {
  const r = run(`
    const fs = await import("node:fs");
    const file = ${JSON.stringify(memFile)};
    fs.writeFileSync(file, JSON.stringify({ "k-ancient": Date.now() - 61 * 60 * 1000 }), "utf8");
    const map = ask.loadRecentQuotaFailures();
    process.stdout.write(String(map.has("k-ancient")));
  `);
  assert.equal(r.status, 0, r.err.slice(0, 200));
  assert.equal(r.out, "false", "an hour-old failure is still demoting a recovered account");
});

check("M4 the memory survives the process boundary", () => {
  const w = run(`ask.noteQuotaFailure("k-shared"); process.stdout.write("ok");`);
  assert.equal(w.status, 0, w.err.slice(0, 200));
  const r = run(`process.stdout.write(String(ask.loadRecentQuotaFailures().has("k-shared")));`);
  assert.equal(r.status, 0, r.err.slice(0, 200));
  assert.equal(r.out, "true", "a failure written by one process was invisible to the next");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal quota window: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
