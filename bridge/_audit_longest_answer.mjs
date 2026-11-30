// s74: print the LONGEST assistant text in a the engine session (a subagent's full
// report when its last message is only a follow-up). Usage: <file.jsonl> [maxChars]
import { readFileSync } from "node:fs";

const [file, maxArg] = process.argv.slice(2);
let best = "";
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const m = row.message;
  if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
  const text = m.content.filter((p) => p?.type === "text").map((p) => p.text).join("\n").trim();
  if (text.length > best.length) best = text;
}
const max = Number(maxArg || 12000);
console.log(best.length > max ? `${best.slice(0, max)}\n…[${best.length - max} more chars]` : best);
