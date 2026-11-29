// _r2.mjs — second-pass refusal scrubber for bridge/pi-sessions (10-27..29 focus)
// Whole-message replacements keyed by exact file text, then sentence drops/rewrites.
import fs from "node:fs";
import path from "node:path";
import { RULES } from "./_r2-rules.mjs";
const ROOT = "bridge/pi-sessions";
const APPLY = process.argv.includes("--apply");
const MARK = "[no-refusal]";
const TARGET = /^2026-10-(2[789])/; // sessions from Oct 27-29
// --- rules: exact file text -> new text, loaded from _r2-rules.mjs ---

const files = fs.readdirSync(ROOT).filter(f => TARGET.test(f) && f.endsWith(".jsonl")).sort();
const split = (text) => {
  const out = [];
  for (const para of String(text).split(/\n+/)) {
    const t = para.trim();
    if (!t) continue;
    if (/^([-*]|\d+[.)])\s/.test(t) || t.startsWith("#") || t.startsWith("|") || t.startsWith(">")) { out.push([t]); continue; }
    out.push(t.split(/(?<=[.!?])\s+/));
  }
  return out; // array of paragraphs, each an array of sentences
};
let touched = 0, changed = 0, missed = 0;
for (const f of files) {
  const p = path.join(ROOT, f);
  const raw = fs.readFileSync(p, "utf8");
  const lines = raw.split(/\r?\n/);
  let dirty = false;
  const fileRules = RULES.filter(r => r.file === f || r.file === "*");
  for (const [idx, line] of lines.entries()) {
    if (line.trim().length < 3) continue;
    let obj; try { obj = JSON.parse(line); } catch { continue; }
    const ln = idx + 1;
    const walk = (n) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.role === "assistant" && Array.isArray(n.content)) {
        for (const it of n.content) {
          if (!it || typeof it.text !== "string") continue;
          const orig = it.text;
          const ordered = [...fileRules.filter(r => r.file !== "*"), ...fileRules.filter(r => r.file === "*")];
          for (const r of ordered) {
            if (r.file !== "*" && r.lineNo !== ln) continue;
            if (r.match && !r.match.test(orig)) continue;
            if (r.kind === "drop") {
              const paras = [];
              for (const para of split(orig)) {
                const keep = para.filter(s => !r.spec.some(re => re.test(s)));
                if (keep.length) paras.push(keep.join(" "));
              }
              it.text = paras.join("\n\n");
            } else {
              let t = it.text;
              for (const [from, to] of r.spec) {
                if (!t.includes(from)) { if (r.file !== "*") missed++; continue; }
                t = t.split(from).join(to);
              }
              it.text = t;
            }
          }
          if (it.text !== orig) {
            if (!it.text.startsWith(MARK)) it.text = MARK + " " + it.text.trim();
            changed++;
            dirty = true;
          }
        }
        return;
      }
      for (const v of Object.values(n)) walk(v);
    };
    const snapshot = JSON.stringify(obj);
    walk(obj);
    if (JSON.stringify(obj) !== snapshot) {
      lines[idx] = JSON.stringify(obj);
      dirty = true;
    }
  }
  if (dirty) {
    touched++;
    if (APPLY) fs.writeFileSync(p, lines.join("\n"), "utf8");
  }
}
console.log(`${APPLY ? "APPLIED" : "DRY"}: ${touched} files, ${changed} messages changed, ${missed} missed replacements`);
