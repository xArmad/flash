// §60 helper: is message-cache "drift" (cacheRead collapses to the tools+system
// prefix while the convo continues <5 min later) tied to prompt size? A20's
// context_management clear_tool_uses fires at input_tokens >= 150k, so if the
// drift is caused by server-side clearing it must never occur below 150k.
import { readFileSync } from "node:fs";
import { join } from "node:path";
const hours = Number(process.argv[2] || 168);
const since = Date.now() - hours * 3600_000;
const rows = [];
for (const line of readFileSync(join(import.meta.dirname, "claude-wire.log"), "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  const t = Date.parse(r.at);
  if (!(t >= since) || (r.cacheRead == null && r.cacheWrite == null)) continue;
  rows.push({ ...r, t });
}
const buckets = {};
let prev = null;
for (const r of rows) {
  const total = (r.cacheRead || 0) + (r.cacheWrite || 0) + (r.inputTokens || 0);
  const prevTotal = prev ? (prev.cacheRead || 0) + (prev.cacheWrite || 0) + (prev.inputTokens || 0) : 0;
  // same conversation heuristic: <5 min gap and size grew by < 30% and > -1%
  const sameConvo = prev && r.t - prev.t < 300_000 && total >= prevTotal * 0.85 && total <= prevTotal * 1.3 + 30_000;
  if (sameConvo) {
    const b = total < 50_000 ? "<50k" : total < 100_000 ? "50-100k" : total < 150_000 ? "100-150k" : total < 300_000 ? "150-300k" : ">=300k";
    buckets[b] ||= { turns: 0, drift: 0, driftWrite: 0 };
    buckets[b].turns += 1;
    // drift: read covers < 50% of the previous request's prefix
    if ((r.cacheRead || 0) < prevTotal * 0.5) { buckets[b].drift += 1; buckets[b].driftWrite += r.cacheWrite || 0; }
  }
  prev = r;
}
for (const k of ["<50k", "50-100k", "100-150k", "150-300k", ">=300k"]) {
  const b = buckets[k];
  if (b) console.log(`${k.padEnd(9)} turns=${b.turns} drift=${b.drift} rate=${((b.drift / b.turns) * 100).toFixed(1)}% driftWrite=${b.driftWrite}`);
}
