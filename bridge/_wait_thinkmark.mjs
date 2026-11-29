import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const dir = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions";
const mark = "THINKMARK-20261025";
const deadline = Date.now() + 90_000;
let found = null;
while (Date.now() < deadline && !found) {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(dir, name);
    let text;
    try { text = readFileSync(full, "utf8"); } catch { continue; }
    if (!text.includes(mark)) continue;
    found = { name, text };
    break;
  }
  if (!found) await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!found) {
  console.log("missing");
  process.exit(2);
}
let level = "";
let reasoning = 0;
let tools = 0;
let assistant = false;
let cwd = "";
for (const line of found.text.split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  if (row.cwd) cwd = row.cwd;
  if (row.type === "thinking_level_change") level = row.thinkingLevel;
  if (row.message?.role === "assistant") {
    assistant = true;
    if (row.message.thinkingLevel) level = row.message.thinkingLevel;
    reasoning += Number(row.message.usage?.reasoning) || 0;
    const blocks = row.message.content || [];
    for (const block of blocks) if (block.type === "toolCall" || block.type === "tool_use") tools += 1;
  }
}
console.log([found.name, "cwd=" + cwd, "level=" + level, "reasoning=" + reasoning, "tools=" + tools, "assistant=" + assistant].join(" | "));
if (!assistant) process.exit(3);
