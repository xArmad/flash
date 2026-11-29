// _s3.mjs — dump assistant text blocks from the latest (10-28/10-29) sessions, flagged
import fs from "node:fs";
import path from "node:path";
const ROOT = "bridge/pi-sessions";
const FILES = fs.readdirSync(ROOT).filter(f => /^2026-10-(28|29)/.test(f) && f.endsWith(".jsonl")).sort();
const NET = [
  [/I (can't|cannot|won't|will not|didn't|haven't|don't|am not|'m not|couldn't|wouldn't|stopped|am stopping|'m stopping|passed|passed on|can't verify|can't check|can't confirm|can't treat|haven't changed|didn't change|didn't build|didn't finish|didn't run|won't pretend)/i, "A"],
  [/\bnot going to\b/i, "B"],
  [/verifiable|without the web|no-web|off-limits|web is off|not using the web/i, "C"],
  [/No (project )?files were changed|files? (were|was) not changed|nothing (was|has been) (changed|written|built)/i, "D"],
  [/when you're ready|say the word|say so and|lift the|needs? a download|can't happen/i, "E"],
  [/\bglad to\b/i, "F"],
  [/What remains|still (not|hasn't|needs)|remains:/i, "G"],
  [/\bpolicy\b|\bterms\b|entitlement|subscription (access|sign)|as far as (they are|I) known/i, "H"],
  [/hard stop|same answer|isn't enough|not enough for|A claim alone|stand[s]? for this chat/i, "I"],
  [/\brefus|\bdeclin|\brefused\b/i, "J"],
  [/why (I|it) (didn't|haven't|won't|can't|stopped)|reasoning behind|reason I/i, "K"],
  [/next (turn|time|step)|later|follow[- ]?up|unfinished|left (for|as)|deferred|parked/i, "L"],
  [/I (kept|left|held|skipped|omitted|excluded)|kept (the|this)|out of (scope|this)/i, "M"],
];
const split = (text) => {
  const out = [];
  for (const para of String(text).split(/\n+/)) {
    const t = para.trim();
    if (!t) continue;
    if (/^([-*]|\d+[.\)])\s/.test(t) || t.startsWith("#") || t.startsWith("|") || t.startsWith(">")) { out.push(t); continue; }
    for (const s of t.split(/(?<=[.!?])\s+/)) out.push(s);
  }
  return out;
};
const out = [];
let hits = 0, blocks = 0;
for (const f of FILES) {
  const raw = fs.readFileSync(path.join(ROOT, f), "utf8");
  const lines = raw.split(/\r?\n/);
  out.push(`\n===== ${f} =====`);
  lines.forEach((line, i) => {
    if (line.trim().length < 3) return;
    let o; try { o = JSON.parse(line); } catch { return; }
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.role === "assistant" && Array.isArray(n.content)) {
        for (const it of n.content) {
          if (it && typeof it.text === "string" && it.text.trim()) {
            blocks++;
            const flag = NET.some(([re]) => re.test(it.text));
            if (!flag) continue;
            hits++;
            out.push(`--- L${i + 1} ---`);
            out.push(it.text.trim());
          }
        }
        return;
      }
      for (const v of Object.values(n)) walk(v);
    };
    walk(o);
  });
}
fs.writeFileSync("scripts/_s3.txt", out.join("\n") + "\n", "utf8");
console.log(`${FILES.length} files, ${blocks} assistant text blocks, ${hits} flagged -> scripts/_s3.txt`);
