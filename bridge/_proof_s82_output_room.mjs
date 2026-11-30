/**
 * @proof-kind offline
 * §82 - the room a Claude request leaves for its answer (output-room.mjs) and
 * the chars-per-token meter it estimates with, driven through the Claude
 * adapter's applyOutputRoom on synthetic bodies.
 *
 * Red on the old code: with no cap, O1/O3 fail (128K requested at 870K of
 * history overflows the 1M window).
 */
import assert from "node:assert/strict";
import { OUTPUT_FLOOR_TOKENS, charsPerTokenMeter, outputRoom } from "./output-room.mjs";
import { applyOutputRoom } from "./claude-desktop.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(true); console.log(`PASS ${name}`); } catch (error) { results.push(false); console.log(`FAIL ${name}: ${error.message}`); }
};

check("O1 outputRoom keeps input + max_tokens under the window: untouched with room, shrunk near the top, never under the floor", () => {
  // plenty of room: a 128K request stays
  assert.equal(outputRoom({ requestedMaxTokens: 128_000, estimatedInputTokens: 500_000 }), 128_000);
  // 850K in: 1M − 850K×1.08 ≈ 82K → the cap bites, and the sum stays under the window
  const at850 = outputRoom({ requestedMaxTokens: 128_000, estimatedInputTokens: 850_000 });
  assert.ok(at850 < 128_000 && Math.abs(at850 - 82_000) <= 1, String(at850));
  assert.ok(850_000 * 1.08 + at850 <= 1_000_000);
  // 990K in: the room is below the floor → the floor (the API's own overflow error is the recovery path)
  assert.equal(outputRoom({ requestedMaxTokens: 128_000, estimatedInputTokens: 990_000 }), OUTPUT_FLOOR_TOKENS);
  // no request figure: the floor
  assert.equal(outputRoom({ requestedMaxTokens: 0, estimatedInputTokens: 10_000 }), OUTPUT_FLOOR_TOKENS);
  // the floor clears every budget-based thinking level (16 384) with answer room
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

check("O3 applyOutputRoom on a request body: a 128K request survives at 500K of history and shrinks at 870K; the Go route carries no max_tokens to cap", () => {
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
  // a body with no max_tokens (an OpenAI-compatible route) is not touched
  const none = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "x".repeat(3_600_000) }] };
  assert.equal(applyOutputRoom(none, { meter }).capped, false);
  assert.equal(none.max_tokens, undefined);
});

console.log(`§82 output room: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
