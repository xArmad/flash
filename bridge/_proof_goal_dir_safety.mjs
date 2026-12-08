#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * A sandbox override must never write goal state outside the sandbox. This was a
 * real accident: a shell that lost the backslashes in a temp path set
 * FLASH_GOAL_DIR to a RELATIVE value, and goal.mjs wrote `u.json` and an
 * `events.jsonl` into the project root.
 *
 * Every check runs in a CHILD process whose fallback is itself a temp directory,
 * so the one guarantee this proof cares about cannot be broken by the proof: a
 * refused value never reaches the owner's real store.
 *
 *   G1  an absolute FLASH_GOAL_DIR is honoured exactly
 *   G2  a relative FLASH_GOAL_DIR is refused: the result is absolute and not the value
 *   G3  a refused value creates nothing in the child's working directory
 *   G4  checkDir follows the same rule
 *
 * Usage: node bridge/_proof_goal_dir_safety.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "goal.mjs");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "goal-dir-proof-"));
const childCwd = fs.mkdtempSync(path.join(sandbox, "cwd-"));

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/**
 * Run a snippet in a child whose FLASH_GOAL_DIR is deliberately mangled.
 *
 * CRITICAL: the child's fallback must point at a temp directory, never at the real
 * install. With goalDir() correctly refusing a relative value, an unsandboxed child
 * would write its test goal into the owner's real store - which is exactly what the
 * first version of this proof did (`stray-check` appeared beside live goals).
 * The `--root` flag below tells goal.mjs where "the real store" is for this run.
 */
function child(script, { goalDir = "mangled-relative-lossy", cwd = childCwd, root = sandbox } = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, FLASH_GOAL_DIR: goalDir, FLASH_GOAL_ROOT: root },
  });
}

check("G1 an absolute FLASH_GOAL_DIR is honoured exactly", () => {
  const abs = path.join(sandbox, "abs-goals");
  const res = child(
    `const g = await import(${JSON.stringify(`file:///${CLI.replace(/\\/g, "/")}`)});
     console.log(g.goalDir());`,
    { goalDir: abs },
  );
  assert.equal(res.status, 0, res.stderr);
  const got = res.stdout.trim().split(/\r?\n/).pop();
  assert.equal(path.resolve(got), path.resolve(abs), `goaldir was ${got}`);
});

check("G2 a relative FLASH_GOAL_DIR is refused (absolute, and not the value)", () => {
  // The child prints the resolved directory as JSON so the assertion is exact.
  const res = child(
    `const g = await import(${JSON.stringify(`file:///${CLI.replace(/\\/g, "/")}`)});
     console.log(JSON.stringify({ dir: g.goalDir() }));`,
  );
  const line = res.stdout.trim().split(/\r?\n/).pop() || "{}";
  let dir = "";
  try { dir = JSON.parse(line).dir || ""; } catch { dir = ""; }
  assert.ok(dir, `no directory printed: ${res.stdout} ${res.stderr}`);
  assert.ok(!dir.includes("mangled-relative-lossy"), `used the mangled value: ${dir}`);
  assert.ok(path.isAbsolute(dir), `not absolute: ${dir}`);
});

check("G3 a refused value creates nothing in the working directory", () => {
  const res = child(
    `const g = await import(${JSON.stringify(`file:///${CLI.replace(/\\/g, "/")}`)});
     g.startGoal("stray-check", "a condition", { global: true });
     console.log("ok");`,
    // The cwd is the place that must stay empty; the fallback store is temp.
    { goalDir: "mangled-relative-lossy", cwd: childCwd },
  );
  assert.equal(res.status, 0, res.stderr);
  const created = fs.readdirSync(childCwd).filter((n) => n.endsWith(".json"));
  assert.deepEqual(created, [], `wrote into the cwd: ${created.join(", ")}`);
});

check("G4 checkDir follows the same rule", () => {
  const res = child(
    `const g = await import(${JSON.stringify(`file:///${CLI.replace(/\\/g, "/")}`)});
     process.env.FLASH_GOAL_CHECKS_DIR = "relative-checks";
     console.log(g.checkDir());`,
  );
  const dir = res.stdout.trim().split(/\r?\n/).pop() || "";
  assert.ok(path.isAbsolute(dir), `checkDir returned a relative path: ${dir}`);
  assert.ok(!dir.includes("relative-checks"), `used the mangled value: ${dir}`);
});

fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`goal dir safety: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
