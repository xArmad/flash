// s74 audit: what the Claude-only send-time passes (dedupe §62, stale-elide §63,
// revert-refusal strip §61b) actually removed on live traffic, from
// bridge/claude-wire.log. Read-only. Usage: node bridge/_audit_wire_savings.mjs [hours=48]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const hours = Number(process.argv[2] || 48);
const since = Date.now() - hours * 3600_000;
const rows = readFileSync(join(import.meta.dirname, "claude-wire.log"), "utf8").split("\n");
let req = 0, withDedupe = 0, dedupeChars = 0, dedupeTool = 0, withElide = 0, elideChars = 0, withStrip = 0, promptChars = 0;
const byTag = {};
for (const line of rows) {
  if (!line.includes('"promptChars"')) continue;
  let r;
  try { r = JSON.parse(line); } catch { continue; }
  if (Date.parse(r.at) < since || r.transport !== "api") continue;
  req += 1;
  promptChars += r.promptChars || 0;
  const d = r.dedupe || r.markerInfo?.dedupe;
  if (d) { withDedupe += 1; dedupeChars += d.savedChars || 0; dedupeTool += d.toolSavedChars || 0; for (const [k, v] of Object.entries(d.byTag || {})) byTag[k] = (byTag[k] || 0) + v; }
  const e = r.staleElide || r.markerInfo?.staleElide;
  if (e) { withElide += 1; elideChars += e.savedChars || 0; }
  if (r.revertRefusal || r.markerInfo?.revertRefusal) withStrip += 1;
}
const avg = (n, d) => (d ? Math.round(n / d) : 0);
console.log(`last ${hours}h api requests=${req} avgPromptChars(after passes)=${avg(promptChars, req)}`);
console.log(`dedupe: requests=${withDedupe} avgSavedChars=${avg(dedupeChars, withDedupe)} avgToolSaved=${avg(dedupeTool, withDedupe)} byTag(total)=${JSON.stringify(byTag)}`);
console.log(`staleElide: requests=${withElide} avgSavedChars=${avg(elideChars, withElide)}`);
console.log(`revertRefusal strip: requests=${withStrip}`);
