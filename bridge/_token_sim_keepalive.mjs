#!/usr/bin/env node
// §61 simulation: what would a cache keepalive (max_tokens:0 replay of the
// last request body every INTERVAL seconds of idle, at most K times) have
// saved on the real claude-wire.log traffic?
//
// Model (relative to base input price = 1, Opus/Sonnet 5.5 read = 0.05):
//   - Each idle gap g (seconds, request-start to next request-start, same model).
//   - Pings fire at INTERVAL, 2*INTERVAL, ... while g > that time, up to K.
//     Each ping costs READ * P (P = prompt tokens of the request it replays).
//   - Without keepalive a gap > 300s whose next request shows a cold miss
//     (cacheRead <= 20k) pays W5 * (P_next_hist) to rewrite.
//   - With keepalive the cache stays warm until lastPing + 300s, so the cold
//     rewrite becomes a read: saving (W5 - READ) * P_hist.
//   - Session ends (no next request) pay all K pings for nothing.
// Usage: node _token_sim_keepalive.mjs [--hours=168] [--interval=270] [--k=6] [--minP=30000]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, "").split("=");
  return [k, v ?? true];
}));
const hours = Number(args.hours || 168);
const INTERVAL = Number(args.interval || 270);
const KS = String(args.k || "1,2,3,4,6,8,12").split(",").map(Number);
const MINP = Number(args.minP || 30000);
const READ = 0.05, W5 = 1.25;
const since = Date.now() - hours * 3600_000;
const file = join(import.meta.dirname, "claude-wire.log");

const starts = new Map();
const rows = [];
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  const t = Date.parse(r.at);
  if (!(t >= since)) continue;
  if (r.promptChars != null && r.requestId) { starts.set(r.requestId, t); continue; }
  if (r.cacheRead == null && r.cacheWrite == null) continue;
  const P = (r.cacheRead || 0) + (r.cacheWrite || 0) + (r.inputTokens || 0);
  rows.push({ model: r.model, start: starts.get(r.requestId) ?? t, end: t, P, read: r.cacheRead || 0, write: r.cacheWrite || 0 });
}
rows.sort((a, b) => a.start - b.start);

let baseCost = 0;
for (const r of rows) baseCost += READ * r.read + W5 * r.write;

const byModel = new Map();
for (const r of rows) { if (!byModel.has(r.model)) byModel.set(r.model, []); byModel.get(r.model).push(r); }

console.log(`rows=${rows.length} hours=${hours} interval=${INTERVAL}s minP=${MINP} baseCacheCost=${Math.round(baseCost)}`);
const gapHist = { "5-10m": 0, "10-20m": 0, "20-40m": 0, "40-60m": 0, ">60m": 0 };
for (const list of byModel.values()) for (let i = 1; i < list.length; i++) {
  const g = (list[i].start - list[i - 1].start) / 1000;
  if (g <= 300) continue;
  const m = g / 60;
  gapHist[m < 10 ? "5-10m" : m < 20 ? "10-20m" : m < 40 ? "20-40m" : m < 60 ? "40-60m" : ">60m"] += 1;
}
console.log("gaps>5m", JSON.stringify(gapHist));

for (const K of KS) {
  let pingCost = 0, saved = 0, pings = 0, rescued = 0, wasted = 0;
  for (const list of byModel.values()) {
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      if (cur.P < MINP) continue;
      const next = list[i + 1];
      const g = next ? (next.start - cur.start) / 1000 : Infinity;
      const n = Math.min(K, Math.max(0, Math.floor((g - 1) / INTERVAL)));
      if (n <= 0) continue;
      pings += n;
      pingCost += n * READ * cur.P;
      const warmUntil = n * INTERVAL + 300;
      const coldMiss = next && g > 300 && next.read <= 20000 && next.write > 20000;
      if (coldMiss && g <= warmUntil) {
        rescued += 1;
        saved += (W5 - READ) * Math.min(next.write, cur.P);
      } else if (!next || g > warmUntil) wasted += 1;
    }
  }
  const net = saved - pingCost;
  console.log(`K=${K} pings=${pings} rescued=${rescued} wastedSeries=${wasted} pingCost=${Math.round(pingCost)} saved=${Math.round(saved)} net=${Math.round(net)} (${(100 * net / baseCost).toFixed(1)}% of cache cost)`);
}
