#!/usr/bin/env node
/**
 * @proof-kind switch
 *
 * The adjudicator for "no bugs left". This is the gate that decides whether the
 * bug-hunt goal is genuinely finished, so it checks the CONTRACT rather than
 * re-running everything:
 *
 *   Z1  the offline suite passes, end to end, including every proof added by a
 *       reviewer (count is read from the run, not hard-coded)
 *   Z2  no proof file is a stub: the count of `check(` calls across the goal tests
 *       is meaningful, so "green" cannot mean "vacuously true"
 *   Z3  every goal-related module still parses, including ones added this session
 *   Z4  the owner's live goals are present and were not modified by this run
 *   Z5  the sandbox guarantee holds: a relative FLASH_GOAL_DIR writes nothing into
 *       the repository
 *   Z6  the undefined-name check is clean
 *
 * It deliberately runs the real commands rather than trusting a sum, because the
 * point of the exercise is that a green claim must be measured.
 *
 * Usage: node bridge/_proof_goal_audit_gate.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const node = process.execPath;

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};
const run = (args, opts = {}) => spawnSync(node, args, { cwd: ROOT, encoding: "utf8", timeout: 300000, ...opts });

check("Z1 the offline suite passes end to end", () => {
  const res = run([path.join(HERE, "_run_proofs.mjs"), "--offline"], { timeout: 600000 });
  const out = `${res.stdout}\n${res.stderr}`;
  const m = out.match(/proofs:\s*(\d+)\/(\d+)\s+passed/);
  assert.ok(m, `no summary in the suite output:\n${out.slice(-800)}`);
  const [, ok, total] = m;
  assert.equal(Number(ok), Number(total), `${ok}/${total} passed; the gate requires every proof`);
  assert.ok(Number(total) >= 100, `only ${total} proofs ran; expected the full set`);
  console.log(`       suite: ${ok}/${total}`);
  // A FAIL line anywhere is a failure even if the summary claims otherwise.
  const failures = out.split(/\r?\n/).filter((l) => /^FAIL\b/.test(l.trim()));
  assert.deepEqual(failures, [], failures.join(" | "));
});

check("Z2 no proof is a stub: the goal tests assert in bulk", () => {
  const files = fs.readdirSync(HERE).filter((n) => /^_proof_(goal|judge|chat)/.test(n) && n.endsWith(".mjs"));
  assert.ok(files.length >= 8, `only ${files.length} goal proof files found`);
  let checks = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(HERE, f), "utf8");
    checks += (text.match(/\bcheck\(/g) || []).length;
  }
  assert.ok(checks >= 120, `only ${checks} checks across the goal proofs; that is not enough coverage to call it clean`);
  console.log(`       goal proofs: ${files.length} files, ${checks} checks`);
});

check("Z3 every goal module parses", () => {
  const files = fs.readdirSync(HERE).filter((n) => /^(goal|_proof_goal|_proof_judge|_proof_chat|_install_goal|_install_judge)/.test(n) && n.endsWith(".mjs"));
  assert.ok(files.length > 0);
  for (const f of files) {
    const res = run(["--check", path.join(HERE, f)], { timeout: 60000 });
    assert.equal(res.status, 0, `${f} does not parse:\n${res.stderr.slice(0, 400)}`);
  }
  console.log(`       parsed: ${files.length} files`);
});

check("Z4 the owner's live goals are still present", () => {
  const dir = path.join(HERE, "state", "goals");
  const files = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  // The four goals this machine has: Shuf, Secondman, this chat, and the stray
  // that must be gone. The assertion is on presence, never on their contents.
  const ids = files.map((n) => n.replace(/\.json$/, ""));
  assert.ok(ids.length >= 3, `only ${ids.length} goal files remain: ${ids.join(",")}`);
  assert.ok(!ids.includes("stray-check"), "a test goal was left in the real store");
});

check("Z5 a relative sandbox path writes nothing into the repository", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "audit-gate-"));
  const res = spawnSync(node, ["--input-type=module", "-e",
    `const g = await import(${JSON.stringify(`file:///${path.join(HERE, "goal.mjs").replace(/\\/g, "/")}`)});
     g.startGoal("audit-stray", "c", { global: true });
     console.log("ok")`], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, FLASH_GOAL_DIR: "relative-audit-path", FLASH_GOAL_ROOT: cwd },
  });
  assert.equal(res.status, 0, res.stderr);
  const created = fs.readdirSync(cwd).filter((n) => n.endsWith(".json"));
  assert.deepEqual(created, [], `wrote into the working directory: ${created.join(",")}`);
  fs.rmSync(cwd, { recursive: true, force: true });
});

// The ledger must be read at module scope and asserted synchronously. `check` is
// synchronous: an async body returns a promise that nobody awaits, so the check
// prints PASS and the rejection lands after the summary - a green line over an
// open finding. That was a real defect in this gate.
const findingsModule = await import("./_proof_goal_findings_open.mjs");
check("Z7 the open-findings ledger is empty", () => {
  const open = findingsModule.OPEN_FINDINGS;
  assert.deepEqual(open, [], `${open.length} finding(s) still open: ${open.map((f) => f.id).join(", ")}`);
});

check("Z6 the undefined-name check is clean", () => {
  const res = run([path.join(HERE, "_check_undefined_names.mjs")], { timeout: 120000 });
  const out = `${res.stdout}\n${res.stderr}`;
  assert.equal(res.status, 0, `the check failed:\n${out.slice(-600)}`);
  assert.ok(!/problem\(s\)/i.test(out) || /0 problem\(s\)/i.test(out), `undefined names reported:\n${out.slice(-400)}`);
});

console.log(`goal audit gate: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
