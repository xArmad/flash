// s74 audit: does an "opening replay" user message (Earlier reply: / Earlier
// tool result:) repeat content that is ALREADY on the engine's active branch as real
// assistant/toolResult messages? If yes, the model sees those turns twice.
// Usage: node bridge/_audit_replay_dup.mjs <file.jsonl>
import { readFileSync } from "node:fs";

const file = process.argv[2];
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
  if (path[i].type === "compaction") {
    const keep = path.findIndex((r) => r.id === path[i].firstKeptEntryId);
    start = keep >= 0 ? keep : i;
    break;
  }
}
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join("\n") : "";
const norm = (s) => s.replace(/\s+/g, " ").trim();
const priorAssistant = [];
let replays = 0, chunks = 0, already = 0, dupChars = 0, replayChars = 0;
for (const row of path.slice(start)) {
  const msg = row.message;
  if (!msg) continue;
  const t = textOf(msg.content);
  if (msg.role === "assistant" || msg.role === "toolResult") { if (t.length > 80) priorAssistant.push(norm(t)); continue; }
  if (msg.role !== "user" || !t.includes("Earlier reply:")) continue;
  replays += 1;
  const parts = t.split(/\n\n(?=Earlier (?:reply|tool result):\n)/).filter((p) => /^Earlier (reply|tool result):/.test(p));
  for (const part of parts) {
    const body = norm(part.replace(/^Earlier (?:reply|tool result):\n?/, ""));
    if (body.length < 120) continue;
    chunks += 1;
    replayChars += part.length;
    const probe = body.slice(0, 160);
    if (priorAssistant.some((a) => a.includes(probe))) { already += 1; dupChars += part.length; }
  }
}
console.log(`replayMsgsOnActiveBranch=${replays} chunks>=120=${chunks} alreadyInPiHistory=${already} replayChars=${replayChars} dupChars=${dupChars}`);
