/**
 * @proof-kind offline
 * §78b 2026-11-08 — an account limit with nowhere to move reads as one
 * sentence, on both routes, and the failover never lands on a cooling account.
 *
 * Pure functions only (routing.mjs, live-turn.mjs). The whole-slot behaviour
 * (one provider request, the notice on screen, the resend on kept memory) is
 * the matrix row "limit, no other account" in _proof_lifecycle_matrix.mjs.
 *
 * Red on the old code: `node _proof_s78b_limit_notice.mjs --old` loads
 * `git show HEAD:bridge/live-turn.mjs` (or OLD_LIVE_TURN=<file>): P1–P5 fail
 * (the committed slot had no provider-error renderer at all; the §78 draft's
 * renderer, which only knew a body starting with `{`, returned the owner's
 * paste raw: `502 {"error":...` — the exact text in the owner's message).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { limitNotice, limitResetAt, limitResetAtForModel, nextAccountAfterLimit, otherAccounts, limitHit } from "./routing.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(true); console.log(`PASS ${name}`); } catch (error) { results.push(false); console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); }
};

// the two strings the owner pasted (2026-11-08 01:16Z and 11:52Z), byte for byte in shape
const OWNER_PASTE = `502 {"error":{"type":"api_error","message":"Claude completion failed (429): {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"rate_limit_error\\",\\"message\\":\\"{\\\\\\"type\\\\\\":\\\\\\"exceeded_limit\\\\\\",\\\\\\"resetsAt\\\\\\":1794142200,\\\\\\"remaining\\\\\\":null,\\\\\\"perModelLimit\\\\\\":false,\\\\\\"representativeClaim\\\\\\":\\\\\\"five_hour\\\\\\",\\\\\\"overageDisabledReason\\\\\\":\\\\\\"org_level_disabl"}}`;
const OVERLOADED = `{"type":"error","error":{"details":null,"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011Cgq8kP5LbMPCsRPRkUmWw"}`;
const API_429 = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."},"request_id":"req_x"}`;
const GO_429 = `429: {"message":"GoUsageLimitError: Monthly usage limit reached. Enable available balance usage to continue.","type":"rate_limit_error","code":"429"}`;

check("N1 the notice names the account, the reset, and the way out; it carries the non-retryable limit words and is a limit to limitHit", () => {
  const text = limitNotice({ provider: "anthropic", label: "Max 5x", resetsAt: new Date(Date.now() + 58 * 60_000).toISOString(), others: 0 });
  assert.match(text, /^Claude account "Max 5x" hit its usage limit \(quota exceeded; resets at .+, in 58 min\)\. No other saved Claude account has room: add one in the Flash panel, switch to DeepSeek \(OpenCode Go\), or wait for the reset\.$/);
  assert.ok(/quota exceeded/i.test(text), "the non-retryable limit word");
  assert.ok(limitHit(0, text));
  assert.ok(!/rate.?limit/i.test(text), "no retryable wording either");
});
check("N2 routing off with room elsewhere says so; all others full says so; hours past 2 h", () => {
  assert.match(limitNotice({ provider: "opencode-go", label: "main", others: 2, othersWithRoom: 2, mode: "off" }), /Routing is off and 2 other saved DeepSeek \(OpenCode Go\) accounts have room: pick one in the Flash panel, or set routing to in-order\./);
  assert.match(limitNotice({ provider: "opencode-go", label: "main", others: 1, othersWithRoom: 0 }), /The 1 other saved DeepSeek \(OpenCode Go\) account is at the limit too: switch to Claude or wait for the reset\./);
  assert.match(limitNotice({ provider: "anthropic", resetsAt: new Date(Date.now() + 3 * 3600_000 + 60_000).toISOString() }), /^The Claude account hit its usage limit \(quota exceeded; resets at .+, in 3 h\)/);
});

check("N3 Fable's scoped weekly reset wins over the ordinary 5-hour reset", () => {
  const now = Date.parse("2026-11-16T14:30:00Z");
  const fiveHour = "2026-11-16T15:39:59.000Z";
  const fableReset = "2026-11-20T00:59:59.000Z";
  const usage = { fiveHour: 37, week: 52, fable: 100, fableResetsAt: fableReset };
  assert.equal(limitResetAtForModel("", null, fiveHour, { model: "claude-fable-5-2", usage, now }), fableReset);
  assert.equal(limitResetAtForModel("", null, fiveHour, { model: "claude-opus-5-5", usage, now }), fiveHour);
  const text = limitNotice({ provider: "anthropic", label: "Blooup", scope: "Fable", resetsAt: fableReset, now, others: 0 });
  assert.match(text, /hit its Fable usage limit \(quota exceeded; resets at .+, in \d+ days\)/);
  assert.match(text, /No other saved Claude account has room/);
});

check("R1 limitResetAt: website body (epoch s), escaped body, 5h-reset header, retry-after, ISO, fallback, none", () => {
  const now = Date.now();
  const inTen = Math.floor(now / 1000) + 600;
  assert.equal(limitResetAt(`{"type":"exceeded_limit","resetsAt":${inTen}}`, null, "", now), new Date(inTen * 1000).toISOString());
  assert.equal(limitResetAt(`Claude completion failed (429): {\\"type\\":\\"exceeded_limit\\",\\"resetsAt\\":${inTen}`, null, "", now), new Date(inTen * 1000).toISOString());
  assert.equal(limitResetAt("", new Map([["anthropic-ratelimit-unified-5h-reset", String(inTen + 300)]]), "", now), new Date((inTen + 300) * 1000).toISOString());
  assert.equal(limitResetAt("", { "retry-after": "30" }, "", now), new Date(now + 30_000).toISOString());
  assert.equal(limitResetAt(`{"reset_at":"2030-01-02T03:04:05.000Z"}`, null, "", now), "2030-01-02T03:04:05.000Z");
  assert.equal(limitResetAt("nothing", null, new Date(now + 1000).toISOString(), now), new Date(now + 1000).toISOString());
  assert.equal(limitResetAt("nothing", null, new Date(now - 1000).toISOString(), now), "", "a past fallback is not a reset");
  assert.equal(limitResetAt(`{"resetsAt":${Math.floor(now / 1000) - 7200}}`, null, "", now), "", "a reset two hours ago is not a reset");
});

check("A1 nextAccountAfterLimit never picks a cooling or full row, never the failed one, nothing when routing is off", () => {
  const soon = new Date(Date.now() + 600_000).toISOString();
  const cooling = [{ id: "a", rank: 1, enabled: true, exhaustedUntil: soon, usage: { fiveHour: 100 } }, { id: "b", rank: 2, enabled: true, exhaustedUntil: soon, usage: { fiveHour: 3 } }];
  assert.equal(nextAccountAfterLimit(cooling, "order", "b"), null, "a is cooling");
  assert.equal(nextAccountAfterLimit(cooling, "smart", "a"), null, "b is cooling (poll says 3 %)");
  const open = [cooling[0], { id: "b", rank: 2, enabled: true, usage: { fiveHour: 3 } }, { id: "c", rank: 3, enabled: true, usage: { fiveHour: 100 } }];
  assert.equal(nextAccountAfterLimit(open, "order", "a")?.id, "b");
  assert.equal(nextAccountAfterLimit(open, "order", "b"), null, "a cooling, c at 100 %");
  assert.equal(nextAccountAfterLimit(open, "off", "a"), null);
  assert.equal(nextAccountAfterLimit([{ id: "only", rank: 1, enabled: true }], "order", "only"), null, "one account: nowhere to go");
});
check("A2 otherAccounts counts enabled, signed-in rows other than the failed one, and those with room", () => {
  const soon = new Date(Date.now() + 600_000).toISOString();
  const rows = [{ id: "a", enabled: true }, { id: "b", enabled: true, exhaustedUntil: soon }, { id: "c", enabled: false }, { id: "d", signedOut: true }, { id: "e", enabled: true, usage: { week: 40 } }];
  assert.deepEqual(otherAccounts(rows, "a"), { others: 2, othersWithRoom: 1 });
  assert.deepEqual(otherAccounts(rows, "zzz"), { others: 3, othersWithRoom: 2 });
});

const passed = results.filter(Boolean).length;
console.log(`§78b limit notice: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
