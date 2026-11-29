// Find API requests that repeat the exact promptChars of an earlier request
// (same body size = likely identical resend) and report their output tokens.
import { readFileSync } from "node:fs";
const hours = Number(process.argv[2] || 24);
const since = Date.now() - hours * 3600e3;
const rows = readFileSync(new URL("./claude-wire.log", import.meta.url), "utf8")
  .split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((r) => r && Date.parse(r.at) >= since);
const req = new Map(); // requestId -> request row
const res = new Map(); // requestId -> usage row
for (const r of rows) {
  if (!r.requestId) continue;
  if (r.promptChars != null) req.set(r.requestId, r);
  else if (r.outputTokens != null || r.cacheRead != null) res.set(r.requestId, r);
}
const seenPc = new Map(); // promptChars -> first at
const dups = [];
for (const [id, r] of req) {
  if (r.transport === "keepalive") continue;
  const prev = seenPc.get(r.promptChars);
  if (prev) dups.push({ at: r.at, prevAt: prev, pc: r.promptChars, gapS: Math.round((Date.parse(r.at) - Date.parse(prev)) / 1000), out: res.get(id)?.outputTokens, read: res.get(id)?.cacheRead, write: res.get(id)?.cacheWrite });
  seenPc.set(r.promptChars, r.at);
}
console.log(`requests=${req.size} dupBodies=${dups.length}`);
const byOut = {};
for (const d of dups) { const k = d.out == null ? "none" : d.out <= 1 ? "<=1" : ">1"; byOut[k] = (byOut[k] || 0) + 1; }
console.log("dup out buckets:", JSON.stringify(byOut));
for (const d of dups.slice(-12)) console.log(`${d.at.slice(11, 19)} prev=${d.prevAt.slice(11, 19)} gap=${d.gapS}s pc=${d.pc} out=${d.out} r=${d.read} w=${d.write ?? 0}`);
