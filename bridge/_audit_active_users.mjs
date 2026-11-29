// s74 audit: list the user messages on the ACTIVE branch (what the model sees)
// after the last compaction, with size, tags and opening words, plus the
// non-message rows (compaction/context_edit/model_change) interleaved.
// Usage: node bridge/_audit_active_users.mjs <file.jsonl> [maxRows=60]
import { readFileSync } from "node:fs";

const [file, maxArg] = process.argv.slice(2);
const byId = new Map();
let last = null;
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  if (row.id) { byId.set(row.id, row); last = row; }
}
const path = [];
for (let cur = last; cur; cur = cur.parentId ? byId.get(cur.parentId) : null) path.push(cur);
path.reverse();
let start = 0;
for (let i = path.length - 1; i >= 0; i -= 1) {
  if (path[i].type === "compaction") { const k = path.findIndex((r) => r.id === path[i].firstKeptEntryId); start = k >= 0 ? k : i; break; }
}
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join("\n") : "";
let shown = 0;
const max = Number(maxArg || 60);
let assistantRun = 0;
for (const row of path.slice(start)) {
  if (shown >= max) break;
  const msg = row.message;
  if (!msg) { if (row.type !== "thinking_level_change") { console.log(`   [${row.type}] ${row.timestamp || ""}`); shown += 1; } continue; }
  if (msg.role !== "user") { assistantRun += 1; continue; }
  const t = textOf(msg.content);
  const tags = [...t.matchAll(/<([a-z][a-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g)].filter((m) => m[0].length > 300).map((m) => `${m[1]}:${m[0].length}`);
  const opener = t.replace(/<([a-z][a-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g, "").replace(/\s+/g, " ").trim().slice(0, 70);
  const replay = /Earlier (reply|tool result):/.test(t) ? " REPLAY" : "";
  console.log(`(+${assistantRun} a/t) USER ${row.timestamp?.slice(0, 19) || ""} chars=${t.length}${replay} ${tags.join(" ")} | ${opener}`);
  assistantRun = 0;
  shown += 1;
}
