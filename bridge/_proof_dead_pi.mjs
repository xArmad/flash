/**
 * @proof-kind offline
 * Flash has no Pi agent, and no file of Flash may still carry Pi code.
 * Owner 2026-11-29: "WHY ARE WE STILL USING PI?" (a new laptop failed with
 * ENOENT on ~/.pi/agent/auth.json the moment an account was selected), then
 * "delete pi from my computer and make sure there isn't any pi code left in
 * flash/reversecursor".
 *
 *   D1 the Pi-era helpers are gone from go-accounts.mjs
 *   D2 the account primitives the panel and the row sync use remain
 *   D3 no tracked code file (any folder, shipped or not) names Pi in its code:
 *      ~/.pi, pi-slot, pi-sessions, Pi's packages or a PI_* knob. Comments
 *      and docs are history and are not code.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as accounts from "./go-accounts.mjs";
import { stripComments } from "./release-files.mjs";

let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} - ${error?.message || error}`); process.exitCode = 1; }
};

check("D1 the Pi-era helpers are gone", () => {
  for (const name of ["pinGoHome", "writeGoKeyFile", "withProviderKey", "goCookNeedsRepin", "GO_AGENT_DIR_ENV", "goHomeDir"]) {
    assert.equal(name in accounts, false, `${name} must be removed`);
  }
});

check("D2 the account primitives remain", () => {
  for (const name of ["addGoAccount", "useGoAccount", "forgetGoAccount", "goKeysForRows", "setGoAccountsChangedHook"]) {
    assert.equal(typeof accounts[name], "function", `${name} must remain exported`);
  }
});

// The code shapes Pi left behind. A proof that guards against Pi (this file,
// the new-machine and clean-install checks) names them on purpose.
export const PI_CODE = /["'`]\.pi["'`]|\.pi[\\/]+agent|\bpi-slot\b|pi-sessions|pi-coding-agent|@mariozechner|@earendil-works\/pi|\bPI_SLOT_|\bpiSlot\b/;
const GUARDS = new Set(["bridge/_proof_dead_pi.mjs", "bridge/_proof_new_machine.mjs", "bridge/_e2e_clean_install.mjs", "bridge/_proof_provider_host.mjs"]);

check("D3 no tracked code file names Pi in its code", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  const offenders = [];
  for (const rel of tracked) {
    if (!/\.(mjs|js|cjs|ps1|cmd|json|yml)$/.test(rel) || GUARDS.has(rel)) continue;
    let text;
    try { text = fs.readFileSync(path.join(root, rel), "utf8"); } catch { continue; }
    const code = stripComments(rel, text);
    const m = code.match(PI_CODE);
    if (m) offenders.push(`${rel}: ${m[0]}`);
  }
  assert.deepEqual(offenders, []);
});

console.log(`\n_proof_dead_pi: ${passed}/3 passed`);
