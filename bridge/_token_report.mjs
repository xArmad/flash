#!/usr/bin/env node
/**
 * §153 — what is burning tokens, from the wire log alone.
 *
 * Reads bridge/claude-wire.log (FLASH_WIRE_LOG overrides), joins each
 * message_stop usage row to the request-fired row with the same requestId,
 * and prints:
 *   - total context tokens, uncached tokens, output, cache-hit %, cost
 *   - the same grouped by model and by session (x-session-affinity)
 *   - the largest uncached turns and the largest costs
 *   - legacy rows written before the API-only transport (no `transport`):
 *     those are the website-fallback turns that had no prompt cache and are
 *     the reason the 5-hour meter moved 10x faster than the cache-hit route.
 *
 * Manual tool, no network. Run after a session or on a timer:
 *   node bridge/_token_report.mjs --hours 5
 *   node bridge/_token_report.mjs --since 2026-11-14T20:00:00Z
 *   node bridge/_token_report.mjs --hours 24 --json
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { factsFor } from "./claude-models.mjs";

const args = new Map();
for (const raw of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(raw);
  if (m) args.set(m[1], m[2] ?? "true");
}
const jsonOut = args.get("json") === "true";
const hours = Number(args.get("hours"));
const sinceArg = args.get("since");
const now = Date.now();
const since = sinceArg
  ? Date.parse(sinceArg)
  : now - (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600_000;
if (!Number.isFinite(since)) {
  console.error("token-report: --since is not a date and --hours is not a number");
  process.exit(2);
}

const WIRE_LOG = process.env.FLASH_WIRE_LOG || join(import.meta.dirname, "claude-wire.log");
let raw = "";
try { raw = readFileSync(WIRE_LOG, "utf8"); } catch (error) {
  console.error(`token-report: cannot read ${WIRE_LOG}: ${String(error?.message || error)}`);
  process.exit(1);
}

const rows = [];
for (const line of raw.split(/\r?\n/)) {
  if (!line.trim()) continue;
  try {
    const row = JSON.parse(line);
    if (row && typeof row.at === "string" && Date.parse(row.at) >= since) rows.push(row);
  } catch { /* a torn last line is not a reason to hide the rest */ }
}

// The fired row carries the request shape; the usage row carries the tokens.
// They share requestId. Keepalive rows have no fired row and are counted
// separately, not as turns.
const fired = new Map();
for (const row of rows) {
  if (row.requestId && row.promptChars > 0 && !fired.has(row.requestId)) fired.set(row.requestId, row);
}
const turns = rows.filter((r) => r.cacheRead != null || r.cacheWrite != null || r.outputTokens != null || r.inputTokens != null);

const costOf = (row) => {
  if (Number.isFinite(row.costUsd)) return row.costUsd;
  const rates = factsFor(String(row.model || "")).cost;
  if (!rates) return 0;
  const inTok = row.inputTokens || 0;
  const read = row.cacheRead || 0;
  const write = row.cacheWrite || 0;
  const w5 = row.cacheWrite5m || 0;
  const w1 = row.cacheWrite1h || 0;
  const other = Math.max(0, write - w5 - w1);
  const out = row.outputTokens || 0;
  return (inTok * rates.input + read * rates.cacheRead + w5 * rates.cacheWrite
    + w1 * (rates.cacheWrite1h ?? rates.input * 2) + other * rates.cacheWrite
    + out * rates.output) / 1e6;
};

// Cache pings are reads with no turn: the 5m keepalive (§159) and the 45m
// model-base refresh (§160/§161). Count them separately so they never inflate
// turn counts or the largest-uncached table.
const isCachePing = (row) => row.transport === "keepalive" || row.transport === "warm-base";
const stats = () => ({ turns: 0, context: 0, uncached: 0, read: 0, write: 0, output: 0, thinking: 0, cost: 0 });
const add = (s, row) => {
  s.turns += 1;
  s.context += (row.inputTokens || 0) + (row.cacheRead || 0) + (row.cacheWrite || 0);
  s.uncached += (row.inputTokens || 0) + (row.cacheWrite || 0) + (row.outputTokens || 0);
  s.read += row.cacheRead || 0;
  s.write += row.cacheWrite || 0;
  s.output += row.outputTokens || 0;
  s.thinking += row.thinkingTokens || 0;
  s.cost += costOf(row);
  return s;
};

const total = stats();
const keepalive = stats();
const warmBase = stats();
const byModel = new Map();
const bySession = new Map();
for (const row of turns) {
  if (isCachePing(row)) {
    add(keepalive, row);
    if (row.transport === "warm-base") add(warmBase, row);
    continue;
  }
  add(total, row);
  const mk = String(row.model || "?");
  add(byModel.get(mk) || byModel.set(mk, stats()).get(mk), row);
  const sk = String(row.session || "(no session id: pre-§153)").slice(0, 64);
  add(bySession.get(sk) || bySession.set(sk, stats()).get(sk), row);
}

const pct = (part, whole) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "0%");
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const usd = (n) => `$${n.toFixed(4)}`;
const sortStats = (map) => [...map.entries()].sort((a, b) => b[1].uncached - a[1].uncached);

const topUncached = turns.filter((r) => !isCachePing(r))
  .sort((a, b) => ((b.inputTokens || 0) + (b.cacheWrite || 0) + (b.outputTokens || 0)) - ((a.inputTokens || 0) + (a.cacheWrite || 0) + (a.outputTokens || 0)))
  .slice(0, 8)
  .map((r) => {
    const shape = fired.get(r.requestId) || {};
    return {
      at: r.at,
      model: r.model,
      session: r.session || "",
      context: (r.inputTokens || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0),
      uncached: (r.inputTokens || 0) + (r.cacheWrite || 0) + (r.outputTokens || 0),
      output: r.outputTokens || 0,
      thinking: r.thinkingTokens || 0,
      promptChars: shape.promptChars || 0,
      systemChars: shape.systemChars || 0,
      toolsChars: shape.toolsChars || 0,
      costUsd: costOf(r),
    };
  });

// Fallback-era rows: a 200 with a fired shape but no transport. The API path
// always stamps transport "api"/"api-retry", so these are the old website
// turns that re-sent the whole transcript uncached.
const legacyFallback = rows.filter((r) => r.status === 200 && r.promptChars > 0 && !r.transport);
const legacyChars = legacyFallback.reduce((a, r) => a + (r.promptChars || 0) + (r.systemChars || 0) + (r.toolsChars || 0), 0);

if (jsonOut) {
  console.log(JSON.stringify({
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    total: { ...total, cacheHitPct: total.context ? Number(((total.read / total.context) * 100).toFixed(1)) : 0 },
    keepalive,
    warmBase,
    byModel: Object.fromEntries(sortStats(byModel)),
    bySession: Object.fromEntries(sortStats(bySession)),
    topUncached,
    legacyFallback: { rows: legacyFallback.length, chars: legacyChars },
  }, null, 2));
  process.exit(0);
}

console.log(`wire log: ${WIRE_LOG}`);
console.log(`window:   ${new Date(since).toISOString()} .. ${new Date(now).toISOString()}`);
console.log(`turns:    ${fmt(total.turns)}`);
console.log(`context:  ${fmt(total.context)} tokens  (cache read ${fmt(total.read)}, write ${fmt(total.write)}, uncached input ${fmt(total.context - total.read - total.write)})`);
console.log(`uncached: ${fmt(total.uncached)} tokens incl. ${fmt(total.output)} output (${fmt(total.thinking)} thinking)`);
console.log(`cache:    ${pct(total.read, total.context)} read, ${pct(total.write, total.context)} write`);
console.log(`cost:     ${usd(total.cost)} at list prices (subscription quota is not dollars)`);
if (keepalive.turns) {
  console.log(`cache pings: ${fmt(keepalive.turns)} (${fmt(warmBase.turns)} warm-base), ${fmt(keepalive.context)} cached tokens re-read, ${usd(keepalive.cost)} — 5m keepalive §159 + 45m base §160`);
}

console.log("\nby model");
for (const [model, s] of sortStats(byModel)) {
  console.log(`  ${model.padEnd(28)} turns ${String(s.turns).padStart(4)}  ctx ${fmt(s.context).padStart(12)}  uncached ${fmt(s.uncached).padStart(10)}  read ${pct(s.read, s.context).padStart(6)}  cost ${usd(s.cost)}`);
}

console.log("\nby session");
for (const [session, s] of sortStats(bySession).slice(0, 12)) {
  console.log(`  ${session.padEnd(28)} turns ${String(s.turns).padStart(4)}  ctx ${fmt(s.context).padStart(12)}  uncached ${fmt(s.uncached).padStart(10)}  read ${pct(s.read, s.context).padStart(6)}  cost ${usd(s.cost)}`);
}

console.log("\nlargest uncached turns");
for (const t of topUncached) {
  console.log(`  ${t.at}  ${String(t.model).padEnd(24)} ctx ${fmt(t.context).padStart(10)}  uncached ${fmt(t.uncached).padStart(8)}  out ${String(t.output).padStart(5)}  chars ${fmt(t.promptChars)}  ${t.costUsd ? usd(t.costUsd) : ""}`);
}

if (legacyFallback.length) {
  console.log(`\nlegacy fallback rows (pre-§153 website, no prompt cache): ${legacyFallback.length}, ${fmt(legacyChars)} chars re-sent full price`);
} else {
  console.log("\nlegacy fallback rows in this window: 0");
}
