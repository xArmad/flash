import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = process.argv[2];
const rl = createInterface({ input: createReadStream(file) });
let shown = 0;
const calls = [];
for await (const line of rl) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const msg = row.message;
  if (!msg) continue;
  if (msg.role === "assistant" && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block?.type === "toolCall") calls.push({ id: block.id, name: block.name });
    }
  }
  if (msg.role !== "toolResult") continue;
  if (shown < 2) {
    console.log("keys", Object.keys(msg).join(","));
    console.log("isError", msg.isError, "contentType", typeof msg.content, "toolCallId", msg.toolCallId);
    shown += 1;
  }
  if (msg.isError) {
    const name = calls.find((item) => item.id === msg.toolCallId)?.name || "?";
    const text = (typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || "")).replace(/\s+/g, " ").slice(0, 160);
    console.log("ERR", name, text);
  }
}
