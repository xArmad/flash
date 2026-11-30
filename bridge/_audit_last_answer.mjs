// s74: print the final assistant text of a the engine session file (a subagent's report).
// Usage: node bridge/_audit_last_answer.mjs <file.jsonl> [maxChars=12000]
import { readFileSync } from "node:fs";

const [file, maxArg] = process.argv.slice(2);
let last = "";
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const m = row.message;
  if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
  const text = m.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n").trim();
  if (text.length > 200) last = text;
}
const max = Number(maxArg || 12000);
console.log(last.length > max ? `${last.slice(0, max)}\n…[${last.length - max} more chars]` : last);
