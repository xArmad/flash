// s74 audit: the engine session JSONL is a tree (id/parentId). Only the path from the
// last leaf back to the root is what the engine sends to the model. This walks that
// path and reports what the model actually saw: message count, chars by role,
// duplicated tagged blocks on the ACTIVE branch only, and the row types.
// Usage: node bridge/_audit_active_branch.mjs <file.jsonl>
import { readFileSync } from "node:fs";

const file = process.argv[2];
const byId = new Map();
const types = {};
let last = null;
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  types[row.type] = (types[row.type] || 0) + 1;
  if (row.id) { byId.set(row.id, row); last = row; }
}
const path = [];
for (let cur = last; cur; cur = cur.parentId ? byId.get(cur.parentId) : null) path.push(cur);
path.reverse();
// A compaction row means the engine summarized everything before firstKeptEntryId.
let start = 0;
for (let i = path.length - 1; i >= 0; i -= 1) {
  if (path[i].type === "compaction") {
    const keep = path.findIndex((r) => r.id === path[i].firstKeptEntryId);
    start = keep >= 0 ? keep : i;
    console.log(`last compaction at path[${i}] keeps from path[${start}]`);
    break;
  }
}
const TAG_RE = /<([a-z][a-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
const seen = new Set();
const chars = {};
let dup = 0, userChars = 0, users = 0;
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text || (p?.type === "toolCall" ? JSON.stringify(p.arguments || {}) : "")).join("\n") : "";
for (const row of path.slice(start)) {
  const msg = row.message;
  if (!msg) continue;
  const t = textOf(msg.content);
  chars[msg.role] = (chars[msg.role] || 0) + t.length;
  if (msg.role !== "user") continue;
  users += 1; userChars += t.length;
  for (const m of t.matchAll(TAG_RE)) {
    if (m[0].length < 300) continue;
    if (seen.has(m[0])) dup += m[0].length;
    seen.add(m[0]);
  }
}
console.log(`rows=${byId.size} types=${JSON.stringify(types)}`);
console.log(`activePath=${path.length} sentToModel=${path.length - start} users=${users}`);
console.log(`charsByRole=${JSON.stringify(chars)}`);
console.log(`dupTaggedOnActiveBranch=${dup} of userChars=${userChars} (${userChars ? (100 * dup / userChars).toFixed(1) : 0}%)`);
