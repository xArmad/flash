// _dump2.mjs — print original assistant text for file-key/line pairs
import fs from "node:fs";
import path from "node:path";
const ROOT = "bridge/pi-sessions";
const a = process.argv.slice(2);
for (let i = 0; i < a.length; i += 2) {
  const key = a[i], lineNo = Number(a[i + 1]);
  const f = fs.readdirSync(ROOT).find(x => x.includes(key) && x.endsWith(".jsonl"));
  if (!f) { console.log(`--- ${key}: no file`); continue; }
  const line = fs.readFileSync(path.join(ROOT, f), "utf8").split(/\r?\n/)[lineNo - 1];
  if (!line) { console.log(`--- ${key} L${lineNo}: no line`); continue; }
  let obj; try { obj = JSON.parse(line); } catch (e) { console.log(`--- ${key} L${lineNo}: parse error`); continue; }
  const texts = [];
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
  console.log(`--- ${f} L${lineNo} ---`);
  console.log(texts.join("\n@@\n") || "(no text)");
}
