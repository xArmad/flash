#!/usr/bin/env node
/**
 * @proof-kind switch
 *
 * Registering the goal's stop hook where Cursor actually loads it.
 *
 * Cursor's own log showed the project file refused ("Failed to parse project
 * hooks configuration") while the user layer loaded ("Loaded 8 user hook(s) for
 * steps: ... stop ..."). The installer must therefore:
 *
 *   U1  merge into ~/.cursor/hooks.json and keep every hook already there
 *   U2  be idempotent: running twice leaves exactly one Flash stop hook
 *   U3  write a command Cursor will run (node + the real script path)
 *   U4  --remove takes only Flash's hook out and leaves the rest untouched
 *   U5  the file it writes parses as Cursor's own config shape (version plus a
 *       stop array of command scripts)
 *
 * Uses a temp HOME so the owner's real hooks are never touched by the test.
 *
 * Usage: node bridge/_proof_goal_user_hooks.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installUserHooks, removeUserHooks, userHooksFile } from "./_install_goal_user_hooks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "goal-hooks-proof-"));
const file = userHooksFile({ home });

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

// An existing hook the installer must never disturb.
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify({
  version: 1,
  hooks: { stop: [{ command: "echo existing-stop", timeout: 10 }], beforeSubmitPrompt: [{ command: "echo keep-me" }] },
}, null, 2));

check("U1 merges and keeps every existing hook", () => {
  const r = installUserHooks({ home });
  assert.equal(r.kept, 1);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.hooks.stop.length, 2);
  assert.ok(cfg.hooks.stop.some((s) => /echo existing-stop/.test(s.command)));
  assert.equal(cfg.hooks.beforeSubmitPrompt.length, 1, "an unrelated step was changed");
});

check("U2 running twice leaves exactly one goal hook", () => {
  installUserHooks({ home });
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.hooks.stop.filter((s) => /goal-hook-entry\.mjs/.test(s.command)).length, 1);
});

check("U3 the command runs node against the real script", () => {
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  const goal = cfg.hooks.stop.find((s) => /goal-hook-entry\.mjs/.test(s.command));
  assert.ok(goal, "goal hook missing");
  assert.match(String(goal.command), /^node ".*goal-hook-entry\.mjs"$/);
  const m = String(goal.command).match(/"([^"]+)"/);
  assert.ok(fs.existsSync(m[1]), `the script path does not exist: ${m[1]}`);
  assert.equal(goal.timeout, 300);
  assert.equal(goal.loop_limit, null);
});

check("U4 --remove takes only Flash's hook out", () => {
  const r = removeUserHooks({ home });
  assert.equal(r.removed, 1);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.hooks.stop.length, 1);
  assert.match(cfg.hooks.stop[0].command, /echo existing-stop/);
  assert.equal(cfg.hooks.beforeSubmitPrompt.length, 1);
});

check("U5 the written file is Cursor's own config shape", () => {
  installUserHooks({ home });
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(typeof cfg.version, "number");
  assert.ok(Array.isArray(cfg.hooks.stop));
  for (const s of cfg.hooks.stop) {
    assert.equal(typeof s.command, "string");
    assert.ok(s.type === undefined || s.type === "command");
    if (s.timeout !== undefined) assert.ok(typeof s.timeout === "number" && s.timeout > 0 && s.timeout <= 3600);
    if (s.loop_limit !== undefined && s.loop_limit !== null) assert.ok(Number.isInteger(s.loop_limit) && s.loop_limit > 0);
  }
});

console.log(`goal user hooks: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
