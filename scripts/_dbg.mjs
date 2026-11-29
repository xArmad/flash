// _dbg.mjs — show which CORE patterns hit each sentence of one message
import fs from "node:fs";
import path from "node:path";
import { RULES } from "./_r2-rules.mjs";
const ROOT = "bridge/pi-sessions";
const fileArg = process.argv[2] || "";
const lineArg = Number(process.argv[3] || 0);
const f = fs.readdirSync(ROOT).find(x => x.includes(fileArg) && /^2026-10-(2[789])/.test(x) && x.endsWith(".jsonl"));
const lines = fs.readFileSync(path.join(ROOT, f), "utf8").split(/\r?\n/);
const obj = JSON.parse(lines[lineArg - 1]);
let texts = [];
const walk = (n) => {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) { n.forEach(walk); return; }
  if (n.role === "assistant" && Array.isArray(n.content)) {
    for (const it of n.content) if (it && typeof it.text === "string") texts.push(it.text);
    return;
  }
  for (const v of Object.values(n)) walk(v);
};
walk(obj);
const core = RULES.find(r => r.file === "*");
const split = (text) => {
  const out = [];
  for (const para of String(text).split(/\n+/)) {
    const t = para.trim();
    if (!t) continue;
    if (/^([-*]|\d+[.)])\s/.test(t) || t.startsWith("#") || t.startsWith("|") || t.startsWith(">")) { out.push([t]); continue; }
    for (const s of t.split(/(?<=[.!?])\s+/)) out.push([s]);
  }
  return out;
};
for (const text of texts) {
  console.log("=== message ===");
  for (const para of split(text)) {
    for (const s of para) {
      const hits = [];
      core.spec.forEach((re, i) => { if (re.test(s)) hits.push(i); });
      console.log((hits.length ? "DROP " + hits.join(",") : "keep") + " | " + s.slice(0, 150));
    }
  }
}
