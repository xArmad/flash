#!/usr/bin/env node
// §60 token audit — cache-aware cost breakdown of claude-wire.log.
// Modeled on bryanvine/token-saver's `token-audit` (measure the bill, not the
// tool's counterfactual). Prices are relative to base input = 1:
//   input 1, cache read 0.1, cache write 5m 1.25, cache write 1h 2, output 5.
// Each big cache write is classified by what preceded it in the same model:
//   cold-gap  : >5 min since the previous request (5m TTL expired)
//   first     : first request seen for this model in the window
//   growth    : write <= 1.5x the prompt growth since previous request (normal)
//   drift     : everything else (prefix changed / marker moved)
// Usage: node _token_audit.mjs [--hours=24] [--json]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? true];
}));
const hours = Number(args.hours || 24);
const file = args.file || join(import.meta.dirname, "claude-wire.log");
const since = Date.now() - hours * 3600_000;

const reqs = new Map();
const rows = [];
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  const t = Date.parse(r.at);
  if (!(t >= since)) continue;
  if (r.promptChars != null && r.requestId) { reqs.set(r.requestId, r); continue; }
  if (r.cacheRead == null && r.cacheWrite == null && r.inputTokens == null) continue;
  rows.push({ ...r, t, req: reqs.get(r.requestId) });
}

const W = { input: 1, read: 0.1, w5: 1.25, w1h: 2, out: 5 };
// §61: Anthropic pricing footnote — Opus 5.5 / Sonnet 5.5 cache reads are
// 0.05x base input (other models 0.1x). Read cost is summed per row.
const readMult = (model) => (/claude-(opus|sonnet)-5-5/.test(String(model || "")) ? 0.05 : W.read);
const tot = { n: 0, input: 0, read: 0, readCost: 0, keepalive: 0, keepaliveCost: 0, w5: 0, w1h: 0, out: 0 };
const cause = { "cold-gap": 0, first: 0, growth: 0, drift: 0 };
const causeN = { "cold-gap": 0, first: 0, growth: 0, drift: 0 };
const gaps = [];
const last = new Map();
for (const r of rows) {
  tot.n += 1;
  tot.input += r.inputTokens || 0;
  tot.read += r.cacheRead || 0;
  tot.readCost += (r.cacheRead || 0) * readMult(r.model);
  if (r.transport === "keepalive") { tot.keepalive += 1; tot.keepaliveCost += (r.cacheRead || 0) * readMult(r.model); }
  const w1h = r.cacheWrite1h || 0;
  const w5 = r.cacheWrite5m ?? Math.max(0, (r.cacheWrite || 0) - w1h);
  tot.w5 += w5; tot.w1h += w1h;
  tot.out += r.outputTokens || 0;
  const write = w5 + w1h;
  const prev = last.get(r.model);
  const gapS = prev ? (r.t - prev.t) / 1000 : null;
  if (gapS != null) gaps.push(gapS);
  if (write > 2000) {
    let c;
    if (!prev) c = "first";
    else if (gapS > 300) c = "cold-gap";
    else {
      const grow = r.req && prev.req ? (r.req.promptChars - prev.req.promptChars) / 3.5 : null;
      c = grow != null && write <= Math.max(4000, grow * 1.5) ? "growth" : "drift";
    }
    cause[c] += w5 * W.w5 + w1h * W.w1h; causeN[c] += 1;
  }
  last.set(r.model, r);
}
const cost = {
  input: tot.input * W.input, read: tot.readCost, write5m: tot.w5 * W.w5,
  write1h: tot.w1h * W.w1h, output: tot.out * W.out,
};
const all = Object.values(cost).reduce((a, b) => a + b, 0) || 1;
const pct = (x) => `${((x / all) * 100).toFixed(1)}%`;
const coldGaps = gaps.filter((g) => g > 300 && g <= 3600).length;
const out = {
  hours, requests: tot.n,
  tokens: { input: tot.input, cacheRead: tot.read, write5m: tot.w5, write1h: tot.w1h, output: tot.out },
  costUnits: Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, Math.round(v)])),
  costShare: Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, pct(v)])),
  hitRate: tot.read / Math.max(1, tot.read + tot.w5 + tot.w1h + tot.input),
  bigWriteCause: Object.fromEntries(Object.keys(cause).map((k) => [k, { n: causeN[k], costUnits: Math.round(cause[k]), share: pct(cause[k]) }])),
  gaps: { total: gaps.length, over5m_under1h: coldGaps, over1h: gaps.filter((g) => g > 3600).length },
  keepalive: { pings: tot.keepalive, costUnits: Math.round(tot.keepaliveCost) },
};
if (args.json) console.log(JSON.stringify(out));
else {
  console.log(`requests=${out.requests} hours=${hours} hitRate=${(out.hitRate * 100).toFixed(1)}%`);
  console.log(`costShare ${JSON.stringify(out.costShare)}`);
  console.log(`bigWriteCause ${JSON.stringify(out.bigWriteCause)}`);
  console.log(`gaps ${JSON.stringify(out.gaps)}`);
}
