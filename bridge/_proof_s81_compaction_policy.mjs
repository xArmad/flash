/**
 * @proof-kind offline
 * §81/§82 2026-11-09 — how a chat uses its window is ONE policy: when it
 * compacts (slot trigger = Pi's between-steps reserve), how much stays
 * verbatim, and how much of the window the answer may take.
 *
 * Owner (§81): "20k limit is stupid, put the max limit of whatever is allowed".
 * Owner (§82): "i want it all verbatim, i want to use my context to it's fullest".
 *
 * Pure: compaction-policy.mjs against temp agent dirs, plus the Claude
 * adapter's applyOutputRoom on a synthetic body. The whole-slot behaviour (a
 * real Pi compaction on a worker that read this policy) is the matrix row
 * "compaction" in _proof_lifecycle_matrix.mjs, both routes.
 *
 * Red on the old code: with §81's half-window policy P1 fails (keep 500K,
 * trigger 700K); with no policy at all (Pi's defaults) P2 fails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_WINDOW_TOKENS, KEEP_RECENT_RATIO, OUTPUT_FLOOR_TOKENS, TRIGGER_RATIO,
  charsPerTokenMeter, compactTrigger, compactionPolicy, outputRoom, readCompactionSettings, writeCompactionPolicy,
} from "./compaction-policy.mjs";
import { applyOutputRoom } from "./claude-desktop.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(true); console.log(`PASS ${name}`); } catch (error) { results.push(false); console.log(`FAIL ${name}: ${error.message}`); }
};
const dir = () => mkdtempSync(path.join(tmpdir(), "s82-policy-"));
const env = {}; // no proof knobs: the live figures

check("P1 the live figures on 1M: compact at 700K, keep 350K verbatim (oldest 350K summarised), Pi's own check at the same 700K", () => {
  assert.equal(TRIGGER_RATIO, 0.7);
  assert.equal(KEEP_RECENT_RATIO, 0.35);
  assert.equal(compactTrigger(DEFAULT_WINDOW_TOKENS, env), 700_000);
  const p = compactionPolicy(DEFAULT_WINDOW_TOKENS, env);
  assert.deepEqual(p, { enabled: true, keepRecentTokens: 350_000, reserveTokens: 300_000 });
  // what gets summarised per compaction: trigger − keep = one worst measured turn (~136K) with room
  assert.ok(compactTrigger(DEFAULT_WINDOW_TOKENS, env) - p.keepRecentTokens >= 136_000);
  // and the next compaction is not immediate: after a compaction the session is keep + summary,
  // so at least trigger − keep − summary(≤ 40K) tokens of new turns fit before the next one
  assert.ok(compactTrigger(DEFAULT_WINDOW_TOKENS, env) - p.keepRecentTokens - 40_000 >= 100_000);
});

check("P2 a Go home with the live shape {compaction:{enabled:true}} (= Pi's 20000 / 16384) is raised to the policy; other keys stay", () => {
  const d = dir();
  writeFileSync(path.join(d, "settings.json"), JSON.stringify({ compaction: { enabled: true }, other: { kept: 1 } }, null, 2));
  const before = readCompactionSettings(d);
  assert.deepEqual(before, { enabled: true, keepRecentTokens: 20_000, reserveTokens: 16_384 });
  const r = writeCompactionPolicy(d, DEFAULT_WINDOW_TOKENS, env);
  assert.deepEqual(r.changed.sort(), ["keepRecentTokens", "reserveTokens"]);
  const after = JSON.parse(readFileSync(path.join(d, "settings.json"), "utf8"));
  assert.deepEqual(after.compaction, { enabled: true, keepRecentTokens: 350_000, reserveTokens: 300_000 });
  assert.deepEqual(after.other, { kept: 1 });
});

check("P3 writing again is a no-op; a missing dir/file is created; a garbled file is replaced", () => {
  const d = dir();
  writeCompactionPolicy(d, DEFAULT_WINDOW_TOKENS, env);
  const stamp = readFileSync(path.join(d, "settings.json"), "utf8");
  assert.deepEqual(writeCompactionPolicy(d, DEFAULT_WINDOW_TOKENS, env).changed, []);
  assert.equal(readFileSync(path.join(d, "settings.json"), "utf8"), stamp);
  const fresh = path.join(dir(), "nested", "agent");
  writeCompactionPolicy(fresh, DEFAULT_WINDOW_TOKENS, env);
  assert.ok(existsSync(path.join(fresh, "settings.json")));
  const bad = dir();
  writeFileSync(path.join(bad, "settings.json"), "{ not json");
  writeCompactionPolicy(bad, DEFAULT_WINDOW_TOKENS, env);
  assert.equal(JSON.parse(readFileSync(path.join(bad, "settings.json"), "utf8")).compaction.keepRecentTokens, 350_000);
});

check("P4 a user's own smaller figures are raised (the policy is the floor for every worker); the proof knobs replace the figures; garbage knobs are ignored", () => {
  const d = dir();
  writeFileSync(path.join(d, "settings.json"), JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 20_000, reserveTokens: 16_384 } }));
  writeCompactionPolicy(d, DEFAULT_WINDOW_TOKENS, env);
  assert.equal(readCompactionSettings(d).keepRecentTokens, 350_000);
  assert.deepEqual(compactionPolicy(1_000_000, { PI_SLOT_KEEP_RECENT_TOKENS: "12000", PI_SLOT_COMPACT_TRIGGER: "700000" }), { enabled: true, keepRecentTokens: 12_000, reserveTokens: 300_000 });
  assert.equal(compactTrigger(1_000_000, { PI_SLOT_COMPACT_TRIGGER: "700000" }), 700_000);
  assert.deepEqual(compactionPolicy(1_000_000, { PI_SLOT_KEEP_RECENT_TOKENS: "lots", PI_SLOT_COMPACT_TRIGGER: "-1" }), compactionPolicy(1_000_000, env));
  // keep can never reach the trigger (Pi would have nothing to summarise)
  assert.ok(compactionPolicy(1_000_000, { PI_SLOT_KEEP_RECENT_TOKENS: "999999", PI_SLOT_COMPACT_TRIGGER: "700000" }).keepRecentTokens < 700_000);
});

check("P5 a smaller window scales every figure; a garbage window falls back to 1M", () => {
  assert.deepEqual(compactionPolicy(200_000, env), { enabled: true, keepRecentTokens: 70_000, reserveTokens: 60_000 });
  assert.equal(compactTrigger(200_000, env), 140_000);
  assert.deepEqual(compactionPolicy("nope", env), compactionPolicy(DEFAULT_WINDOW_TOKENS, env));
});

check("O1 outputRoom keeps input + max_tokens under the window: untouched with room, shrunk near the top, never under the floor", () => {
  // plenty of room: Pi's 128K stays
  assert.equal(outputRoom({ requestedMaxTokens: 128_000, estimatedInputTokens: 500_000 }), 128_000);
  // 850K in: 1M − 850K×1.08 ≈ 82K → the cap bites, and the sum stays under the window
  const at850 = outputRoom({ requestedMaxTokens: 128_000, estimatedInputTokens: 850_000 });
  assert.ok(at850 < 128_000 && Math.abs(at850 - 82_000) <= 1, String(at850));
  assert.ok(850_000 * 1.08 + at850 <= 1_000_000);
  // 990K in: the room is below the floor → the floor (the API's own overflow error is the recovery path)
  assert.equal(outputRoom({ requestedMaxTokens: 128_000, estimatedInputTokens: 990_000 }), OUTPUT_FLOOR_TOKENS);
  // no request figure: the floor
  assert.equal(outputRoom({ requestedMaxTokens: 0, estimatedInputTokens: 10_000 }), OUTPUT_FLOOR_TOKENS);
  // the floor clears every budget-based thinking level Pi sends (16 384) with answer room
  assert.ok(OUTPUT_FLOOR_TOKENS >= 16_384 + 8_000);
});

check("O2 the chars-per-token meter starts at 3.5, learns from (bodyChars, contextTokens) pairs, ignores junk, stays in 2..6", () => {
  const m = charsPerTokenMeter();
  assert.equal(m.value, 3.5);
  assert.equal(m.estimateTokens(3_500_000), 1_000_000);
  m.note(1_829_825, 456_751); // a real pair from the owner's wire log: 4.006 chars/token
  assert.ok(Math.abs(m.value - 4.006) < 0.01, String(m.value));
  m.note(50, 10); // junk: too small to count
  assert.ok(Math.abs(m.value - 4.006) < 0.01);
  m.note(100_000, 1_000); // 100 chars/token: clamped to 6 and averaged in
  assert.ok(m.value > 4 && m.value <= 6, String(m.value));
  assert.equal(m.samples, 2);
});

check("O3 applyOutputRoom on a request body: the 128K Pi sends survives at 500K of history and shrinks at 870K; the Go route carries no max_tokens to cap", () => {
  const meter = charsPerTokenMeter(4);
  const bodyAt = (tokens) => ({ model: "claude-opus-5-5", max_tokens: 128_000, messages: [{ role: "user", content: "x".repeat(tokens * 4 - 40) }], system: [], tools: [] });
  const small = bodyAt(500_000);
  const r1 = applyOutputRoom(small, { meter });
  assert.equal(r1.capped, false);
  assert.equal(small.max_tokens, 128_000);
  const big = bodyAt(870_000);
  const r2 = applyOutputRoom(big, { meter });
  assert.equal(r2.capped, true);
  assert.ok(big.max_tokens < 128_000 && big.max_tokens >= OUTPUT_FLOOR_TOKENS, String(big.max_tokens));
  assert.ok(r2.estInput * 1.08 + big.max_tokens <= 1_000_000, `${r2.estInput} + ${big.max_tokens}`);
  // a body with no max_tokens (what Pi sends on the OpenAI-compatible route) is not touched
  const none = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "x".repeat(3_600_000) }] };
  assert.equal(applyOutputRoom(none, { meter }).capped, false);
  assert.equal(none.max_tokens, undefined);
});

console.log(`§82 compaction policy: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
