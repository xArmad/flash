/**
 * @proof-kind offline
 * Flash has no Pi agent, so nothing may still depend on Pi's login file.
 * Owner 2026-11-29: "WHY ARE WE STILL USING PI?" - a new laptop failed with
 * ENOENT on ~/.pi/agent/auth.json the moment an account was selected.
 *
 *   D1 the Pi-era helpers are gone from go-accounts.mjs (pinGoHome,
 *      writeGoKeyFile, withProviderKey, GO_AGENT_DIR_ENV, goHomeDir)
 *   D2 the account primitives remain (add, use, forget, keys for the rows)
 *   D3 no shipped file reads or writes ~/.pi except credentials.mjs, the one
 *      place an old install's key is imported once
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as accounts from "./go-accounts.mjs";
import { releaseFiles, stripComments } from "./release-files.mjs";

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

check("D3 no shipped code touches ~/.pi except the one-time import", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const offenders = [];
  for (const rel of releaseFiles()) {
    if (!/\.(mjs|js|ps1)$/.test(rel) || rel === "bridge/credentials.mjs") continue;
    const code = stripComments(rel, fs.readFileSync(path.join(root, rel), "utf8"));
    if (/["'`]\.pi["'`]|\.pi[\\/]+agent/.test(code)) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});

console.log(`\n_proof_dead_pi: ${passed}/3 passed`);
