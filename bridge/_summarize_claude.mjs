import { readFileSync } from "node:fs";
import path from "node:path";

const full = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions/2026-10-25T15-14-44-388Z_2f7e19e8-dc6e-48bb-9d28-10b7e17f7ca3--anthropic-f3ba172f.jsonl";
const lines = readFileSync(full, "utf8").split(/\n/).filter(Boolean);
let model = "";
let provider = "";
let thinking = "";
let users = 0;
const tools = [];
for (const line of lines) {
  const row = JSON.parse(line);
  if (row.type === "thinking_level_change") thinking = JSON.stringify(row.thinkingLevel ?? row);
  if (row.type === "model_change") model = String(row.modelId || row.model || "");
  const msg = row.message || {};
  if (msg.model) model = String(msg.model);
  if (msg.provider) provider = String(msg.provider);
  if (msg.thinkingLevel) thinking = String(msg.thinkingLevel);
  if (msg.role === "user") users += 1;
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  for (const block of blocks) {
    if (block?.type === "toolCall") {
      const args = block.arguments || {};
      tools.push(block.name + " " + String(args.file_path || args.path || args.command || "").slice(0, 80));
    }
    if (row.message?.role === "toolResult" && block?.type === "text") {
      /* counted below */
    }
  }
  if (msg.role === "toolResult") {
    tools.push("result " + msg.toolName + " isError=" + Boolean(msg.isError));
  }
}
console.log("lines", lines.length);
console.log("model", model);
console.log("provider", provider);
console.log("thinking", thinking);
console.log("userRows", users);
console.log(tools.join("\n"));
const html = readFileSync("C:/Users/armad/Documents/flash-testbed/public/index.html", "utf8");
console.log("keptWelcome", html.includes("Welcome."));
console.log("markC", html.includes("FLASHMARK-20261025-C"));
const greet = readFileSync("C:/Users/armad/Documents/flash-testbed/src/greet.mjs", "utf8");
console.log("greetStillMarked", greet.includes("FLASHMARK-20261025-A"));
