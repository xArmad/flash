/**
 * A hidden PowerShell that never exits must not freeze the caller forever.
 *
 * `spawnSync` with no `timeout` waits for the child with no bound. On
 * 2026-10-27 the slot stopped answering `/health` while its listener stayed
 * up, three times, and only a process kill recovered it. This pins the bound
 * on the one synchronous PowerShell helper the slot and the Claude service
 * share: a child that sleeps past the bound has to fail, and a normal call
 * must still return its output.
 */
import assert from "node:assert/strict";
import { runPowerShell } from "./claude-secret.mjs";

const started = Date.now();
let message = "";
try {
  runPowerShell("Start-Sleep -Seconds 30", "", { timeoutMs: 1500 });
  throw new Error("the helper waited for a child that never exits");
} catch (error) {
  message = error instanceof Error ? error.message : String(error);
}
const waited = Date.now() - started;
assert.match(message, /within 2s/, `the bound was not reported: ${message}`);
assert.ok(waited < 15_000, `the helper blocked for ${waited}ms`);

const out = runPowerShell("[Console]::Out.Write('secret-proof-ok')", "");
assert.equal(out, "secret-proof-ok", `a normal call returned ${JSON.stringify(out)}`);

console.log(
  `secret timeout ok: a 30 s child failed in ${waited}ms with the bound named; a normal call still returns its output`,
);
