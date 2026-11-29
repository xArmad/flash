/**
 * @proof-kind offline
 * D12: dead Pi helper exports are gone from go-accounts.mjs, while the account
 * primitives and pinned-home writer the D7 migration will consume remain.
 *
 * The proof imports the real module (no source regex) and drives the stub
 * router plus its log text in the engine test. It never opens go-accounts/**.
 */
import assert from "node:assert/strict";
import * as accounts from "./go-accounts.mjs";

let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} — ${error?.message || error}`); process.exitCode = 1; }
};

check("GO_AGENT_DIR_ENV and goHomeDir are no longer exported", () => {
  assert.equal("GO_AGENT_DIR_ENV" in accounts, false, "GO_AGENT_DIR_ENV must be removed");
  assert.equal("goHomeDir" in accounts, false, "goHomeDir must be removed");
});

check("the account primitives and pinGoHome remain exported", () => {
  for (const name of ["pinGoHome", "addGoAccount", "useGoAccount"]) {
    assert.equal(typeof accounts[name], "function", `${name} must remain exported`);
  }
});

console.log(`\n_proof_dead_pi: ${passed}/2 passed`);
