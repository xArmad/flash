import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const dir = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions";
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".jsonl"))
  .map((name) => ({ name, mtime: statSync(path.join(dir, name)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime)
  .slice(0, 8);

for (const file of files) {
  const lines = readFileSync(path.join(dir, file.name), "utf8").split(/\n/).filter(Boolean);
  let model = "";
  let provider = "";
  let level = "";
  let reasoning = 0;
  let thinkChars = 0;
  let thinkMsgs = 0;
  let assistants = 0;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const msg = row.message || {};
    if (msg.model) model = msg.model;
    if (msg.provider) provider = msg.provider;
    if (msg.thinkingLevel) level = msg.thinkingLevel;
    if (row.type === "thinking_level_change") level = String(row.thinkingLevel ?? row.level ?? level);
    const usage = msg.usage || {};
    reasoning += Number(usage.reasoning) || 0;
    if (msg.role === "assistant") assistants += 1;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    for (const block of blocks) {
      if (block?.type === "thinking") {
        thinkMsgs += 1;
        thinkChars += String(block.thinking || "").length;
      }
    }
  }
  const when = new Date(file.mtime).toISOString();
  console.log([when, file.name.slice(0, 48), model || "-", provider || "-", "level=" + (level || "-"), "reasoningTokens=" + reasoning, "thinkMsgs=" + thinkMsgs, "thinkChars=" + thinkChars, "assistants=" + assistants].join(" | "));
}
