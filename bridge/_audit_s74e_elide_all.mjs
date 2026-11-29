// §74e audit: run _proof_s63_stale_elide.mjs section B against every anthropic
// Pi session (newest first, up to N) and aggregate the B3 net-saving numbers.
// Question it answers: is stale-elide a net win on real sessions, or only on
// the session that happened to be newest when the proof was written?
import { readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "pi-sessions");
const limit = Number(process.argv[2]) || 25;
const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic"))
  .map((f) => ({ f, s: statSync(path.join(dir, f)) }))
  .sort((a, b) => b.s.mtimeMs - a.s.mtimeMs).slice(0, limit);
const rows = [];
for (const { f, s } of files) {
  const r = spawnSync(process.execPath, [path.join(here, "_proof_s63_stale_elide.mjs"), f], { encoding: "utf8", timeout: 120000 });
  const out = String(r.stdout || "");
  const pick = (rw) => {
    const m = new RegExp(`read weight ${rw.replace(".", "\\.")} — net saving (-?[\\d.]+)%`).exec(out);
    return m ? Number(m[1]) : null;
  };
  const b2 = /saved=(-?[\d.]+)%/.exec(out);
  const seg = /segments=(\d+) requests=(\d+) jumps=(\d+)/.exec(out);
  rows.push({ file: f.slice(0, 40), mb: +(s.size / 1e6).toFixed(1), requests: seg ? +seg[2] : 0, jumps: seg ? +seg[3] : 0, sentSaved: b2 ? +b2[1] : null, net05: pick("0.05"), net10: pick("0.1"), net25: pick("0.25") });
}
console.table(rows);
const valid = rows.filter((r) => r.net10 != null && r.requests > 0);
const wins = valid.filter((r) => r.net10 > 0).length;
console.log(JSON.stringify({ sessions: valid.length, netWinAt0_1: wins, netLossAt0_1: valid.length - wins }));
