import { readFileSync } from "node:fs";

const file = process.argv[2];
const text = readFileSync(file, "utf8");
let pending = [];
for (const line of text.split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const msg = row.message;
  if (!msg) continue;
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  if (msg.role === "assistant") {
    for (const block of blocks) {
      if (block?.type === "toolCall" || block?.type === "tool_use") {
        pending.push({ id: block.id, name: block.name });
      }
    }
  }
  if (msg.role === "toolResult" || msg.role === "tool") {
    for (const block of blocks) {
      const err = block?.isError || msg.isError;
      if (!err) continue;
      const id = block?.toolCallId || msg.toolCallId;
      const name = pending.find((item) => item.id === id)?.name || block?.name || "?";
      const raw = String(block?.content || block?.text || msg.content || "").replace(/\s+/g, " ").slice(0, 140);
      console.log(name + " | " + raw);
    }
  }
}
