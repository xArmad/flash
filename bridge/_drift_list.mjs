// List big cache writes (> 50k) in the last N hours with the matching request
// row's dedupe/staleElide info, to classify each rewrite.
import { readFileSync } from "node:fs";
const hours = Number(process.argv[2] || 1);
const since = Date.now() - hours * 3600e3;
const rows = readFileSync(new URL("./claude-wire.log", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && Date.parse(r.at) >= since);
const req = new Map();
for (const r of rows) if (r.promptChars && r.requestId) req.set(r.requestId, r);
for (const r of rows) {
  if (!(r.cacheWrite > 50000)) continue;
  const q = req.get(r.requestId) || {};
  console.log(`${r.at.slice(11, 19)} w=${r.cacheWrite} r=${r.cacheRead} pc=${q.promptChars ?? "?"} markers=${JSON.stringify(q.markerMsgIdxs ?? null)} elideB=${q.staleElide?.boundary ?? "-"} dedupe=${q.dedupe?.savedChars ?? "-"} cleared=${r.clearedInputTokens ?? "-"}`);
}
