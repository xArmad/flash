import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const dir = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions";
const names = readdirSync(dir).filter((n) => n.endsWith(".jsonl") && (n.includes("d4b61f57") || n.includes("3851f829")));
for (const name of names) {
  console.log("---", name);
  const lines = readFileSync(path.join(dir, name), "utf8").split(/\n/).filter(Boolean);
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.type === "thinking_level_change") {
      console.log("thinking_level", JSON.stringify(row.thinkingLevel ?? row.level ?? row));
      continue;
    }
    if (row.type === "model_change") {
      console.log("model_change", row.modelId || row.model || row.provider || "");
      continue;
    }
    if (row.type !== "message") continue;
    const msg = row.message || {};
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    for (const block of blocks) {
      if (block?.type === "toolCall" || block?.type === "tool_use") {
        const args = block.arguments || block.input || {};
        const brief = args.path || args.file_path || args.command || args.filePath || "";
        console.log("call", msg.role, block.name, String(brief).slice(0, 120));
      }
      if (block?.type === "toolResult" || block?.type === "tool_result") {
        const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content || block);
        console.log("result", block.name || "", "isError=" + Boolean(block.isError || block.is_error), text.replace(/\s+/g, " ").slice(0, 180));
      }
    }
    if (msg.role === "toolResult" || msg.role === "tool") {
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || "");
      console.log("toolmsg", "isError=" + Boolean(msg.isError || msg.is_error), text.replace(/\s+/g, " ").slice(0, 180));
    }
  }
}
