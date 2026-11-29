import { readFileSync } from "node:fs";
const lines = readFileSync(process.argv[2], "utf8").split(/\n/).filter(Boolean);
for (const line of lines) {
  const row = JSON.parse(line);
  const message = row.message || {};
  const role = message.role || row.type;
  if (role === "user") continue;
  const content = message.content;
  if (!Array.isArray(content)) {
    console.log(role, row.type || "");
    continue;
  }
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text") console.log(role, "text", JSON.stringify(block.text).slice(0, 400));
    else if (block.type === "thinking") console.log(role, "thinking", block.thinkingSignature ? "sig" : "nosig", String(block.thinking || "").length);
    else if (block.type === "toolCall" || block.type === "tool_use") console.log(role, "tool", block.name, JSON.stringify(block.arguments || block.input || {}).slice(0, 300));
    else console.log(role, block.type, JSON.stringify(block).slice(0, 300));
  }
}
