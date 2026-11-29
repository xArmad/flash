import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { controlStatus, pinAndLoadClaude } from "./claude-accounts.mjs";
import { unprotectText } from "./claude-secret.mjs";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "go-accounts");
let packed = "";
for (const id of readdirSync(root)) {
  const file = join(root, id, "key.bin");
  if (existsSync(file)) {
    packed = readFileSync(file, "utf8");
    break;
  }
}

async function time(label, fn) {
  const start = performance.now();
  await fn();
  const ms = Math.round(performance.now() - start);
  console.log(JSON.stringify({ label, ms }));
  return ms;
}

const first = await time("dpapi-first", async () => { unprotectText(packed); });
const second = await time("dpapi-second", async () => { unprotectText(packed); });
// §74d: prepareClaude (a proof-only wrapper) is gone; this is the call the
// transport makes. It now also loads the session asynchronously, so it is
// timed for the pick only when the session is already cached.
await pinAndLoadClaude(""); // first call unlocks the saved login (DPAPI, ~300 ms, async)
const route = await time("prepare-claude", async () => { await pinAndLoadClaude(""); });
const panel = await time("control", async () => {
  const status = await controlStatus();
  assert.equal(JSON.stringify(status).includes("sessionKey"), false);
  assert.equal(JSON.stringify(status).includes("sk-"), false);
  // §74d: was `used === 2`, a snapshot of one day's live usage. The contract
  // is that every row carries a number (or null) from the last saved percent.
  assert.ok(status.accounts.length > 0 && status.accounts.every((account) => account.used === null || Number.isFinite(account.used)));
});
assert.ok(first > 50, "the first unlock still has to ask Windows");
assert.ok(second < 30, "a repeat unlock stays in memory");
assert.ok(route < 80, "routing must not wait for the usage site");
assert.ok(panel < 80, "the panel must open from the last saved percents");
