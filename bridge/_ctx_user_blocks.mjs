// §62 measurement: how much of the live user text is repeated Cursor
// boilerplate (identical XML-ish blocks re-sent on every user turn)?
import { readFileSync } from "node:fs";
const file = process.argv[2];
const entries = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const byId = new Map(entries.map((e) => [e.id, e]));
const removed = new Set(entries.filter((e) => e.type === "context_edit" && e.replacement == null).map((e) => e.targetId));
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
let start = 0;
chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
const live = chain.slice(start).filter((e) => e.type === "message" && !removed.has(e.id) && e.message.role === "user");
const TAG_RE = /<([a-z_]+)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g;
const tagChars = {};
const dupTagChars = {};
const seen = new Set();
let total = 0;
let i = 0;
for (const e of live) {
  const c = e.message.content;
  const text = Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : String(c);
  total += text.length;
  const tags = [];
  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(text))) {
    tags.push(`${m[1]}:${m[0].length}`);
    tagChars[m[1]] = (tagChars[m[1]] || 0) + m[0].length;
    if (seen.has(m[0])) dupTagChars[m[1]] = (dupTagChars[m[1]] || 0) + m[0].length;
    else seen.add(m[0]);
  }
  i += 1;
  console.log(`user#${i} len=${text.length} blocks=${Array.isArray(c) ? c.length : 1} tags=${tags.join(" ")}`.slice(0, 260));
}
console.log(`\nuser msgs=${live.length} totalChars=${total}`);
console.log("chars by tag:", JSON.stringify(tagChars));
const dup = Object.values(dupTagChars).reduce((a, x) => a + x, 0);
console.log(`identical repeats by tag: ${JSON.stringify(dupTagChars)} => ${dup} chars (${(100 * dup / total).toFixed(1)}% of user text)`);
