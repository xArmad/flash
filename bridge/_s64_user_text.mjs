// §64 measurement: after §62 dedupe, what is left in user text, and how much
// of it is paragraphs already sent in an earlier user message (untagged
// repeats, e.g. Cursor's replay of earlier user queries)?
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dedupeContext } from "./context-dedupe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sessDir = path.join(here, "pi-sessions");
const sessFile = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic")).map((f) => path.join(sessDir, f)).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs)[0];
const entries = readFileSync(sessFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const byId = new Map(entries.map((e) => [e.id, e]));
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
let start = 0;
chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
const hist = chain.slice(start).filter((e) => e.type === "message" && e.message.role === "user").map((e) => ({ role: "user", content: Array.isArray(e.message.content) ? e.message.content.filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) : [{ type: "text", text: String(e.message.content) }] }));
const out = dedupeContext(hist).messages;
const seenPara = new Set();
let total = 0, repeat = 0;
out.forEach((m, i) => {
  const text = m.content.map((c) => c.text).join("\n");
  total += text.length;
  const paras = text.split(/\n{2,}/);
  let rep = 0;
  for (const p of paras) {
    if (p.length >= 40 && seenPara.has(p)) rep += p.length;
    seenPara.add(p);
  }
  repeat += rep;
  const tags = [...text.matchAll(/<([a-z_]+)[ >]/g)].map((x) => x[1]).filter((t, j, a) => a.indexOf(t) === j).join(",");
  console.log(`user#${i + 1} len=${text.length} repeatedParas=${rep} tags=${tags}`.slice(0, 200));
});
console.log(`total=${total} repeatedParagraphChars=${repeat} (${(100 * repeat / total).toFixed(1)}%)`);
const last = out[out.length - 1].content.map((c) => c.text).join("\n");
console.log("--- newest user msg, untagged head (300 chars) ---");
console.log(last.replace(/<([a-z_]+)[\s\S]*?<\/\1>/g, "<$1/>").slice(0, 600));
