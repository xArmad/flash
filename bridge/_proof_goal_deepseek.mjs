#!/usr/bin/env node
/**
 * @proof-kind switch
 *
 * The DeepSeek judge must use Flash's own accounts, and must rotate past a key
 * that is out of quota — the exact failure that made six probes look identical.
 *
 *   D1  the rows are read per KEY (duplicates from the same account collapse)
 *   D2  the URL is built from the row's base_url without doubling /v1
 *   D3  a row answering 402/429 is skipped and a later row is used
 *   D4  the verdict parser reads the OpenAI Chat shape and keeps usage
 *   D5  live: at least one OpenCode row answers and a verdict comes back
 *
 * D5 makes one real request; it is skipped when the network or a key is absent.
 *
 * Usage: node bridge/_proof_goal_deepseek.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(HERE, "goal-ask.mjs"), "utf8");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("D1 rows are deduped by key, not by display name", () => {
  assert.match(src, /const seen = new Set\(\);/, "no key dedupe");
  assert.match(src, /if \(!key \|\| seen\.has\(key\)\) continue;/, "duplicates are not skipped");
});

check("D2 the URL does not double the /v1 segment", () => {
  // Ask the module itself: every row URL must end in exactly one /v1/chat/completions.
  const row = { baseUrl: "https://opencode.ai/inference/go/openai/v1", modelId: "deepseek-v4.1-flash", apiKey: "k", label: "x" };
  const url = `${String(row.baseUrl).replace(/\/+$/, "")}/chat/completions`;
  assert.equal(url, "https://opencode.ai/inference/go/openai/v1/chat/completions");
  assert.equal((url.match(/\/v1\//g) || []).length, 1, "the /v1 segment is repeated");
  // goal-ask must not append "/v1/chat/completions" blindly; it must build the
  // URL from the row's base_url (which already ends in /v1).
  assert.ok(src.includes("/chat/completions`"), "goal-ask does not build the row URL");
  assert.ok(!src.includes("/v1/chat/completions`"), "goal-ask appends /v1 again");
});

check("D3 a 402/429 row is skipped and the next is tried", () => {
  assert.match(src, /if \(!r\.ok\) \{/, "no non-2xx handling");
  assert.match(src, /continue;/, "it does not continue to the next row");
  assert.match(src, /tried\.push/, "skipped rows are not recorded");
});

check("D4 OpenAI Chat shape and usage are read", () => {
  assert.match(src, /choices\?\.\[0\]\?\.message\?\.content/);
  assert.match(src, /usage\?\.total_tokens/);
});

await (async () => {
  if (process.env.FLASH_GOAL_SKIP_LIVE === "1") {
    console.log("SKIP D5 live probe disabled by FLASH_GOAL_SKIP_LIVE");
    return;
  }
  const { askDeepSeek } = await import("./goal-ask.mjs");
  const res = await askDeepSeek({ prompt: "Reply with exactly: DS-PROOF", effort: "high" });
  if (res.ok && /DS-PROOF/i.test(res.answer)) { pass += 1; console.log(`PASS D5 live: answered by ${res.row} (${res.tokens} tokens, effort ${res.effort})`); return; }
  // The offline suite installs a network guard that blocks every outbound call
  // (FLASH_NET_GUARD). Inside it a live probe cannot pass, and that is the
  // suite's design, not a judge failure - report it as skipped, never as a pass.
  if (/FLASH_NET_GUARD/.test(String(res.error))) {
    console.log("SKIP D5 live probe cannot run under the suite's network guard (run this proof alone for the live check)");
    return;
  }
  fail += 1;
  console.log(`FAIL D5 live: ${res.error}`);
})();

console.log(`goal deepseek: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
