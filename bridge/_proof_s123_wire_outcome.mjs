/**
 * @proof-kind offline
 * §123 2026-11-13 — a live Claude proof must distinguish the native API from
 * the website fallback. The old live proof accepted any completed run, so a
 * 200 from claude.ai looked like success. This locks the classifier used by
 * `_proof_cursor_go_direct.mjs`:
 *   - all API 200 -> api-200
 *   - fallback after 503 -> website-fallback
 *   - fallback after 429 -> quota-429 (reported separately)
 *   - no matching wire row -> no-wire-row
 */
import assert from "node:assert/strict";
import { classifyWireRows } from "./claude-wire-outcome.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(true); console.log(`PASS ${name}`); }
  catch (error) { results.push(false); console.log(`FAIL ${name}: ${error.message}`); }
};
const row = (at, status, transport) => ({ at, model: "claude-sonnet-4-6", status, transport });
const base = "2026-11-13T10:00:00.000Z";

check("W1 all API 200 is the only native success", () => {
  const out = classifyWireRows([row(base, 200, "api"), row(base, 200, "api")], { model: "claude-sonnet-4-6", since: base });
  assert.equal(out.kind, "api-200");
  assert.equal(out.fallbackRows.length, 0);
});

check("W2 a website fallback after 503 fails the normal-row rule", () => {
  const out = classifyWireRows([row(base, 503, "api"), row(base, 0, "website-fallback"), row(base, 200, "")], { model: "claude-sonnet-4-6", since: base });
  assert.equal(out.kind, "website-fallback");
  assert.equal(out.fallbackRows.length, 1);
});

check("W3 a fallback whose preceding API refusal is 429 is a distinct quota exception", () => {
  const out = classifyWireRows([row(base, 429, "api"), row(base, 0, "website-fallback"), row(base, 200, "")], { model: "claude-sonnet-4-6", since: base });
  assert.equal(out.kind, "quota-429");
  assert.equal(out.fallbackRows.length, 1);
});

check("W4 a dated wire alias still matches its family row", () => {
  const dated = { ...row(base, 200, "api"), model: "claude-haiku-4-5-20251001" };
  assert.equal(classifyWireRows([dated], { model: "claude-haiku-4-5", since: base }).kind, "api-200");
});

check("W5 rows before the turn or for another model are ignored", () => {
  const old = { ...row("2026-11-13T09:59:00.000Z", 0, "website-fallback") };
  const other = { ...row(base, 0, "website-fallback"), model: "claude-opus-5" };
  const out = classifyWireRows([old, other], { model: "claude-sonnet-4-6", since: base });
  assert.equal(out.kind, "no-wire-row");
});

check("W6 a 429 with no fallback is still the distinct quota exception", () => {
  const out = classifyWireRows([row(base, 429, "api")], { model: "claude-sonnet-4-6", since: base });
  assert.equal(out.kind, "quota-429");
  assert.equal(out.fallbackRows.length, 0);
});

console.log(`§123 live wire outcome: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);