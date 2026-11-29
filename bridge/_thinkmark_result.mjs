import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const file = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions/2026-10-26T03-17-38-350Z_36594253-b4da-4675-81c8-d314bf1d530c-f3ba172f.jsonl";
const levels = [];
let thinkChars = 0;
let toolNames = [];
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  if (row.type === "thinking_level_change") levels.push(row.thinkingLevel);
  const blocks = row.message?.content || [];
  for (const block of blocks) {
    if (block.type === "thinking") thinkChars += String(block.thinking || "").length;
    if (block.type === "toolCall" || block.type === "tool_use") toolNames.push(block.name || block.toolName || "?");
  }
}
console.log("levels", levels.join(","));
console.log("thinkChars", thinkChars);
console.log("tools", toolNames.join(","));

const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
const row = db.prepare("SELECT created_at_ms, display_name, model_id, reasoning_effort, status FROM llm_calls ORDER BY created_at_ms DESC LIMIT 3").all();
for (const call of row) {
  console.log(new Date(Number(call.created_at_ms)).toISOString(), call.display_name, call.model_id, call.reasoning_effort, call.status);
}
