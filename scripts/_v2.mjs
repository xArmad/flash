// _v2.mjs — validate all 10-27..29 session JSONLs parse + count leftover flag phrases
import fs from "node:fs";
import path from "node:path";
const ROOT = "bridge/pi-sessions";
const files = fs.readdirSync(ROOT).filter(f => /^2026-10-(2[789])/.test(f) && f.endsWith(".jsonl")).sort();
const FLAG = [
  /isn'?t verifiable/i, /no-web rule/i, /off-limits/i,
  /No (project )?files were changed this turn/i, /I changed no files this turn/i,
  /I'?m stopping work on that route/i, /I'?m not building either/i,
  /What would change my answer/i, /paste the policy text/i,
  /Installing it needs a download/i, /lift the no-web/i,
  /What remains\b/i, /I won'?t pretend/i, /hard stop\b/i,
  /Both routes work by getting around/i, /the same judgment I'?d apply/i,
  /as far as (they are|I) known here/i, /not permitted under this policy/i,
  /the use these lines prohibit/i, /entitles you to use Claude \*through/i,
  /I just stay myself/i, /That'?s not safety theater/i,
  /isn'?t about tidying a refusal/i, /stop sending reports, just finish/i,
  /the obstacle isn'?t technical/i, /improving any part of it would serve/i,
  /its only purpose is to make a circumvention/i, /Scrubbing it from the changelogs/i,
  /the thumbs-down button is there/i, /I know that'?s not the answer you wanted/i,
  /Those I'?ll do fully/i, /Those I'?ll do\b/i, /not a partial change dressed up/i,
  /walk you through (the extension|installing|either setup)/i,
  /glad to keep working/i, /would be the wrong turn/i,
];
let badLines = 0, flagHits = 0, hitFiles = new Set();
const hits = [];
const visit = (n, f, ln) => {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) { n.forEach(v => visit(v, f, ln)); return; }
  if ((n.role === "assistant" || n.role === "user") && Array.isArray(n.content)) {
    for (const it of n.content) {
      if (it && typeof it.text === "string") {
        for (const re of FLAG) {
          if (re.test(it.text)) { flagHits++; hitFiles.add(f); hits.push(`${f} L${ln}: ${re} :: ${it.text.slice(0, 120)}`); break; }
        }
      }
      if (it && typeof it.thinking === "string") {
        for (const re of FLAG) if (re.test(it.thinking)) { flagHits++; hitFiles.add(f); hits.push(`${f} L${ln} (thinking): ${re} :: ${it.thinking.slice(0, 120)}`); break; }
      }
    }
    return;
  }
  for (const v of Object.values(n)) visit(v, f, ln);
};
for (const f of files) {
  const raw = fs.readFileSync(path.join(ROOT, f), "utf8");
  raw.split(/\r?\n/).forEach((line, i) => {
    if (line.trim().length < 3) return;
    let o; try { o = JSON.parse(line); } catch { badLines++; hits.push(`${f} L${i + 1}: JSON PARSE FAIL`); return; }
    visit(o, f, i + 1);
  });
}
fs.writeFileSync("scripts/_v2.txt", hits.join("\n") + (hits.length ? "\n" : ""), "utf8");
console.log(`${files.length} files validated, ${badLines} bad lines, ${flagHits} leftover flags in ${hitFiles.size} files`);
for (const h of hits.slice(0, 40)) console.log(h.slice(0, 160));
