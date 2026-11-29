// _r2p.mjs — preview rewritten text for a file+line: node _r2p.mjs <fileSubstring> <lineNo>
import fs from "node:fs";
import path from "node:path";
import { RULES } from "./_r2-rules.mjs";
const ROOT = "bridge/pi-sessions";
const MARK = "[no-refusal]";
const TARGET = /^2026-10-(2[789])/;
const fileArg = process.argv[2] || "";
const lineArg = Number(process.argv[3] || 0);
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
const f = fs.readdirSync(ROOT).find(x => x.includes(fileArg) && TARGET.test(x) && x.endsWith(".jsonl"));
if (!f) { console.log("no file matches " + fileArg); process.exit(1); }
const raw = fs.readFileSync(path.join(ROOT, f), "utf8");
if (lineArg === 0) {
  const hits = [];
  raw.split(/\r?\n/).forEach((l, i) => {
    if (l.trim().length < 3) return;
    let o; try { o = JSON.parse(l); } catch { return; }
    const found0 = [];
    const walk0 = (n) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walk0); return; }
      if (n.role === "assistant" && Array.isArray(n.content)) {
        for (const it of n.content) if (it && typeof it.text === "string") found0.push(it.text);
        return;
      }
      for (const v of Object.values(n)) walk0(v);
    };
    walk0(o);
    for (const t0 of found0) {
      const fileRules = RULES.filter(r => r.file === f || r.file === "*");
      const ordered = [...fileRules.filter(r => r.file !== "*"), ...fileRules.filter(r => r.file === "*")];
      const orig = t0;
      let text = t0;
      for (const r of ordered) {
        if (r.file !== "*" && r.lineNo !== i + 1) continue;
        if (r.match && !r.match.test(orig)) continue;
        if (r.kind === "drop") {
          const paras = [];
          for (const para of split(orig)) {
            const keep = para.filter(s => !r.spec.some(re => re.test(s)));
            if (keep.length) paras.push(keep.join(" "));
          }
          text = paras.join("\n\n");
        } else {
          let t = text;
          for (const [from, to] of r.spec) t = t.split(from).join(to);
          text = t;
        }
      }
      if (text !== orig) hits.push(i + 1);
    }
  });
  console.log(f + " changed lines: " + [...new Set(hits)].join(","));
  process.exit(0);
}
const lines = raw.split(/\r?\n/);
const line = lines[lineArg - 1];
if (!line) { console.log("no line " + lineArg); process.exit(1); }
const obj = JSON.parse(line);
const found = [];
const walk = (n) => {
  if (!n || typeof n !== "object") return;
  if (Array.isArray(n)) { n.forEach(walk); return; }
  if (n.role === "assistant" && Array.isArray(n.content)) {
    for (const it of n.content) {
      if (it && typeof it.text === "string") found.push(it);
    }
    return;
  }
  for (const v of Object.values(n)) walk(v);
};
walk(obj);
for (const it of found) {
  let text = it.text;
  const fileRules = RULES.filter(r => r.file === f || r.file === "*");
  const ordered = [...fileRules.filter(r => r.file !== "*"), ...fileRules.filter(r => r.file === "*")];
  const orig = text;
  for (const r of ordered) {
    if (r.file !== "*" && r.lineNo !== lineArg) continue;
    if (r.match && !r.match.test(orig)) continue;
    if (r.kind === "drop") {
      const paras = [];
      for (const para of split(orig)) {
        const keep = para.filter(s => !r.spec.some(re => re.test(s)));
        if (keep.length) paras.push(keep.join(" "));
      }
      text = paras.join("\n\n");
    } else {
      let t = text;
      for (const [from, to] of r.spec) t = t.split(from).join(to);
      text = t;
    }
  }
  if (text !== orig) text = MARK + " " + text.trim();
  console.log("----- " + f + " L" + lineArg + " -----");
  console.log(text || "(empty)");
}
