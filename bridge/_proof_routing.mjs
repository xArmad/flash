// @proof-kind offline
import assert from "node:assert/strict";
import http from "node:http";
import { identityHoldMs, limitFailure, mergeUsage, refreshClaudeUsage } from "./claude-accounts.mjs";
import { parseGoUsage, refreshGoUsage } from "./go-accounts.mjs";
import { limitHit, pickAccount, usageLookupSignal } from "./routing.mjs";
import { usageFromAccount, usageFromLimit } from "./claude-desktop.mjs";

const rows = [
  { id: "a", rank: 1, enabled: true, selected: false, usage: { fiveHour: 100, week: 10 } },
  { id: "b", rank: 2, enabled: true, selected: true, usage: { fiveHour: 20, week: 10 } },
  { id: "c", rank: 3, enabled: false, selected: false, usage: { fiveHour: 0, week: 0 } },
];

assert.equal(pickAccount(rows, "off").id, "b");
assert.equal(pickAccount(rows, "order").id, "b");
assert.equal(pickAccount(rows, "smart").id, "b");
assert.equal(pickAccount([
  { id: "full", rank: 1, enabled: true, selected: true, usage: { fiveHour: 100, week: 100 } },
  { id: "open", rank: 2, enabled: true, selected: false, usage: { fiveHour: 40, week: 10 } },
], "order").id, "open");
assert.equal(pickAccount([
  { id: "high", rank: 1, enabled: true, selected: true, usage: { rolling: 80, week: 10, month: 5 } },
  { id: "low", rank: 2, enabled: true, selected: false, usage: { rolling: 10, week: 4, month: 1 } },
], "smart").id, "low");
assert.equal(pickAccount([
  { id: "known", rank: 2, enabled: true, selected: false, usage: { fiveHour: 50 } },
  { id: "unknown", rank: 1, enabled: true, selected: true, usage: null },
], "smart").id, "known");
assert.equal(limitHit(429, ""), true);
assert.equal(limitHit(400, "nope"), false);
assert.equal(limitHit(200, "rate limit reached"), true);
assert.equal(limitFailure("Claude completion failed (429): usage limit"), true);
assert.equal(limitFailure("Claude completion failed (400): bad request"), false);

const parsed = parseGoUsage({
  usage: {
    rolling: { status: "ok", percent: 4, resetsAt: "2026-08-13T16:27:38.287Z" },
    weekly: { status: "ok", percent: 3, resetsAt: "2026-08-17T00:00:00.287Z" },
    monthly: { status: "rate-limited", percent: 1, resetsAt: "2026-09-13T06:06:01.287Z" },
  },
});
// §69: parseGoUsage now also forwards resetsAt per window for the Flash
// panel's reset-time line. tightest() ignores those fields.
assert.equal(parsed.rolling, 4);
assert.equal(parsed.week, 3);
assert.equal(parsed.month, 100);
assert.equal(parsed.rollingResetsAt, "2026-08-13T16:27:38.287Z");
assert.equal(parsed.weekResetsAt, "2026-08-17T00:00:00.287Z");
assert.equal(parsed.monthResetsAt, "2026-09-13T06:06:01.287Z");
assert.deepEqual(usageFromLimit({
  type: "message_limit",
  message_limit: {
    windows: {
      "5h": { status: "within_limit", utilization: 0.02 },
      "7d": { status: "within_limit", utilization: 0.02 },
    },
  },
}), { fiveHour: 2, week: 2 });
assert.equal(usageFromLimit({
  message_limit: { windows: { "5h": { status: "rejected", utilization: 0.2 } } },
}).fiveHour, 100);
assert.equal(usageFromLimit({
  message_limit: { windows: { "5h": { status: "within_limit", utilization: 1 } } },
}).fiveHour, 100);
assert.deepEqual(usageFromLimit({
  type: "message_limit",
  message_limit: { rateLimit: { windows: { "5h": { utilization: 0.4 }, "7d": { utilization: 0.15 } } } },
}), { fiveHour: 40, week: 15 });
const heavy = usageFromAccount({
  five_hour: { utilization: 0.72 },
  seven_day: { utilization: 94 },
});
// §69: usageFromAccount also forwards fiveHourResetsAt/weekResetsAt; the
// values are null when the response block carried no timestamp.
assert.deepEqual(heavy, { fiveHour: 72, fiveHourExact: 0.72, week: 94, weekExact: 0.94, fiveHourResetsAt: null, weekResetsAt: null, weekBreakdown: null });
assert.deepEqual(usageFromAccount({
  five_hour: { utilization: 47 },
  seven_day: { utilization: 14 },
  seven_day_sonnet: { utilization: 0 },
}), { fiveHour: 47, fiveHourExact: 0.47, week: 14, weekExact: 0.14, fiveHourResetsAt: null, weekResetsAt: null, weekBreakdown: null });
assert.deepEqual(usageFromAccount({ five_hour: { utilization: 1 } }), { fiveHour: 1, fiveHourExact: 0.01, week: null, weekExact: null, fiveHourResetsAt: null, weekResetsAt: null, weekBreakdown: null });
// §169: the scoped Fable weekly limit is separate from the generic week total.
const fableUsage = usageFromAccount({
  five_hour: { utilization: 37 },
  seven_day: { utilization: 52 },
  limits: [{
    kind: "weekly_scoped",
    percent: 100,
    resets_at: "2026-11-20T00:59:59Z",
    scope: { model: { display_name: "Fable" } },
  }],
});
assert.equal(fableUsage.fable, 100);
assert.equal(fableUsage.fableExact, 1);
assert.equal(fableUsage.fableResetsAt, "2026-11-20T00:59:59.000Z");
assert.equal(pickAccount([
  { id: "heavy", rank: 1, enabled: true, selected: true, usage: heavy },
  { id: "light", rank: 2, enabled: true, selected: false, usage: { fiveHour: 20, week: 10 } },
], "smart").id, "light");
assert.deepEqual(mergeUsage({ fiveHour: 10, week: 80 }, { fiveHour: 2, week: null }), { fiveHour: 2, fiveHourExact: null, week: 80, weekExact: null, fiveHourResetsAt: null, weekResetsAt: null });
assert.deepEqual(mergeUsage({ fiveHour: 10, week: 80 }, { fiveHour: 2, week: 0 }), { fiveHour: 2, fiveHourExact: null, week: 0, weekExact: null, fiveHourResetsAt: null, weekResetsAt: null });
// §69: merge keeps the newer reset time and does not clobber a saved one
// when the incoming event omits it.
assert.deepEqual(
  mergeUsage(
    { fiveHour: 10, week: 80, fiveHourResetsAt: "2026-11-05T19:00:00Z" },
    { fiveHour: 2 },
  ),
  { fiveHour: 2, fiveHourExact: null, week: 80, weekExact: null, fiveHourResetsAt: "2026-11-05T19:00:00Z", weekResetsAt: null },
);
assert.deepEqual(
  mergeUsage(
    { fiveHour: 10, week: 80, fiveHourResetsAt: "2026-11-05T19:00:00Z" },
    { fiveHour: 2, fiveHourResetsAt: "2026-11-06T00:00:00Z" },
  ),
  { fiveHour: 2, fiveHourExact: null, week: 80, weekExact: null, fiveHourResetsAt: "2026-11-06T00:00:00Z", weekResetsAt: null },
);
assert.deepEqual(
  mergeUsage(
    { fiveHour: 10, week: 52, fable: 100, fableResetsAt: "2026-11-20T00:59:59.000Z" },
    { fiveHour: 2 },
  ),
  { fiveHour: 2, fiveHourExact: null, week: 52, weekExact: null, fiveHourResetsAt: null, weekResetsAt: null, fable: 100, fableExact: null, fableResetsAt: "2026-11-20T00:59:59.000Z" },
);
assert.equal(identityHoldMs(true), 300000);
assert.equal(identityHoldMs(false), 15000);
const hung = http.createServer(() => {});
await new Promise((resolve) => hung.listen(0, "127.0.0.1", resolve));
const hungPort = hung.address().port;
const hungStarted = Date.now();
await assert.rejects(fetch(`http://127.0.0.1:${hungPort}/usage`, { signal: usageLookupSignal(250) }));
assert.ok(Date.now() - hungStarted < 2000);
await new Promise((resolve) => hung.close(resolve));

const claudeAccounts = await refreshClaudeUsage();
const go = await refreshGoUsage();
const safe = {
  claude: claudeAccounts.map((account) => ({
    label: account.label,
    plan: account.plan,
    used: account.used,
    usage: account.usage,
    rank: account.rank,
    enabled: account.enabled,
  })),
  go: go.map((account) => ({
    label: account.label,
    tail: account.tail,
    used: account.used,
    usage: account.usage,
    rank: account.rank,
    enabled: account.enabled,
  })),
};
const dumped = JSON.stringify(safe);
assert.equal(dumped.includes("sessionKey"), false);
assert.equal(dumped.includes("sk-"), false);
console.log(JSON.stringify(safe));
