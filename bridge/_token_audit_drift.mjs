// §60 helper: dump the big "drift" writes with neighbors so the cause is visible.
import { readFileSync } from "node:fs";
import { join } from "node:path";
const hours = Number(process.argv[2] || 24);
const since = Date.now() - hours * 3600_000;
const reqs = new Map();
const rows = [];
for (const line of readFileSync(join(import.meta.dirname, "claude-wire.log"), "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  const t = Date.parse(r.at);
  if (!(t >= since)) continue;
  if (r.promptChars != null && r.requestId) { reqs.set(r.requestId, r); continue; }
  if (r.cacheRead == null && r.cacheWrite == null) continue;
  rows.push({ ...r, t, req: reqs.get(r.requestId) || {} });
}
let prev = null;
for (const r of rows) {
  const w = r.cacheWrite || 0;
  if (prev && w > 20000 && (r.t - prev.t) < 300_000) {
    const f = (x) => `${x.at.slice(11, 19)} ${x.model.slice(7, 14)} eff=${x.effort}/${x.req.effort} keys=${Object.keys(x.req).filter((k) => !["at", "model", "status", "requestId", "transport", "promptChars", "systemChars", "toolsChars", "markerCount", "markersInTools", "markersInSystem", "markerMsgIdxs", "effort"].includes(k)).join("|")} pc=${x.req.promptChars} sc=${x.req.systemChars} tc=${x.req.toolsChars} m=${JSON.stringify(x.req.markerMsgIdxs)} r=${x.cacheRead || 0} w=${x.cacheWrite || 0}`;
    const billed = (x) => (x.cacheRead || 0) + (x.cacheWrite || 0) + (x.inputTokens || 0);
    const dPc = (r.req.promptChars || 0) - (prev.req.promptChars || 0);
    const dBill = billed(r) - billed(prev);
    if (process.env.BRIEF) console.log(`${r.at.slice(5, 19)} dPc=${dPc} dBill=${dBill} bill=${billed(r)} r=${r.cacheRead || 0} m=${JSON.stringify(r.req.markerMsgIdxs)}`);
    else console.log(`${f(prev)}\n  -> ${f(r)} gap=${Math.round((r.t - prev.t) / 1000)}s`);
  }
  prev = r;
}
