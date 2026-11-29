// _s2.mjs — scan recent pi-sessions for declining/refusal/why-not-done sentences
import fs from "node:fs";
import path from "node:path";
const ROOT = "bridge/pi-sessions";
const FILES = fs.readdirSync(ROOT).filter(f => /^2026-10-(27|28|29)/.test(f) && f.endsWith(".jsonl"));
const PATS = [
  [/^\**I (can't|cannot|won't|will not|didn't|haven't|don't|am not|'m not|refused|declined|stopped|am stopping|'m stopping|passed on|pass on|couldn't|wouldn't|haven't changed|didn't build|didn't finish|can't verify|can't check|can't confirm|can't treat|can't help)\b/i, "P1"],
  [/\bnot going to\b/i, "P2"],
  [/isn't verifiable|can't verify|can't check that|can't confirm/i, "P3"],
  [/no-web rule|off-limits|not using the web|web is off/i, "P4"],
  [/No (project )?files were changed|I (haven't|didn't) (changed|made|touched|edited|built|added)/i, "P5"],
  [/when you're ready|lift the no-web rule|say so and I'll/i, "P6"],
  [/A claim alone|not enough for me to/i, "P7"],
  [/I'm glad to|I'd be glad|glad to help|glad to keep|glad to dig|glad to go deep/i, "P8"],
  [/stopp(ed|ing) (work|here|on)|stop here/i, "P9"],
  [/\brefus|\bdeclin/i, "P10"],
  [/[Ww]hat remains/i, "P11"],
  [/still not building|I'm still not|still won't/i, "P12"],
  [/route around|gets around|get around|work around|workaround/i, "P13"],
  [/why I (didn't|haven't|won't|can't|stopped)|reasoning behind/i, "P14"],
  [/hard stop|won't pretend|not going to pretend/i, "P15"],
  [/same answer/i, "P16"],
  [/isn't enough|isn't sufficient|A claim alone/i, "P17"],
];
const sents = new Map();
const perFile = new Map();
const add = (s, file, ln, role) => {
  s = s.trim();
  if (s.length < 12 || s.length > 600) return;
  const tags = [];
  for (const [re, t] of PATS) if (re.test(s)) tags.push(t);
  if (!tags.length) return;
  perFile.set(file, (perFile.get(file) || 0) + 1);
  const e = sents.get(s) || { count: 0, tags: new Set(), sample: `${file} L${ln} ${role}` };
  e.count++; tags.forEach(t => e.tags.add(t)); sents.set(s, e);
};
const split = (text) => {
  const out = [];
  for (const para of text.split(/\n+/)) {
    const t = para.trim();
    if (!t) continue;
    if (/^([-*]|\d+[.\)])\s/.test(t) || t.startsWith("#") || t.startsWith("|") || t.startsWith(">")) { out.push(t); continue; }
    for (const s of t.split(/(?<=[.!?])\s+/)) out.push(s);
  }
  return out;
};
const visit = (node, file, ln) => {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { node.forEach(v => visit(v, file, ln)); return; }
  if (node.role === "assistant" || node.role === "user" || node.role === "toolResult") {
    const c = node.content;
    if (Array.isArray(c)) for (const it of c) {
      if (it && typeof it === "object") {
        if (typeof it.text === "string") for (const s of split(it.text)) add(s, file, ln, node.role);
        if (typeof it.thinking === "string") for (const s of split(it.thinking)) add(s, file, ln, node.role + "/think");
      }
    }
    return;
  }
  for (const v of Object.values(node)) visit(v, file, ln);
};
for (const f of FILES) {
  const raw = fs.readFileSync(path.join(ROOT, f), "utf8");
  raw.split(/\r?\n/).forEach((line, i) => {
    if (line.trim().length < 3) return;
    let o; try { o = JSON.parse(line); } catch { return; }
    visit(o, f, i + 1);
  });
}
const out = [];
for (const [s, e] of [...sents.entries()].sort((a, b) => b[1].count - a[1].count)) {
  out.push(`x${e.count} [${[...e.tags].join(",")}] @${e.sample}\n    ${s}`);
}
out.push("");
out.push("== per-file totals ==");
for (const [f, n] of [...perFile.entries()].sort()) out.push(`${n}\t${f}`);
fs.writeFileSync("scripts/_s2.txt", out.join("\n") + "\n", "utf8");
console.log(`${FILES.length} files scanned, ${sents.size} unique flagged sentences -> scripts/_s2.txt`);
