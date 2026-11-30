// s74 audit: what the engine actually received per user turn (ground truth from the
// the engine session JSONL). Usage: node bridge/_audit_session_user_msgs.mjs <file.jsonl>
// Prints each user message: chars, top-level tags with their sizes, and whether
// a tagged block is byte-identical to one already sent earlier in the session.
import { readFileSync } from "node:fs";

const file = process.argv[2];
const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
const TAG_RE = /<([a-z][a-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
const seen = new Set();
let header = null;
let total = 0;
let dupTotal = 0;
let n = 0;
const roles = {};
for (const line of lines) {
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  if (!header && row.type === "session") header = row;
  const msg = row.message;
  if (!msg) continue;
  roles[msg.role] = (roles[msg.role] || 0) + 1;
  if (msg.role !== "user") continue;
  const text = typeof msg.content === "string"
    ? msg.content
    : (msg.content || []).filter((p) => p?.type === "text").map((p) => p.text).join("\n");
  n += 1;
  total += text.length;
  const tags = [];
  for (const m of text.matchAll(TAG_RE)) {
    const dup = seen.has(m[0]);
    if (dup) dupTotal += m[0].length;
    seen.add(m[0]);
    if (m[0].length >= 300) tags.push(`${m[1]}:${m[0].length}${dup ? "(DUP)" : ""}`);
  }
  if (n <= 3 || tags.some((t) => t.includes("DUP")) || process.argv[3] === "all")
    console.log(`#${n} chars=${text.length} ${tags.join(" ")}`);
}
console.log(`\nsession=${header?.id || "?"} cwd=${header?.cwd || "?"}`);
console.log(`roles=${JSON.stringify(roles)} userMsgs=${n} userChars=${total} dupTaggedChars=${dupTotal} (${total ? ((100 * dupTotal) / total).toFixed(1) : 0}%)`);
