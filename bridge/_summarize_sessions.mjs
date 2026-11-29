import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const dir = path.join(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname), "pi-sessions");
const wanted = [
  "2026-10-25T15-09-19-691Z_d4b61f57-fc36-4553-871b-bfec139f9f42-f3ba172f.jsonl",
  "2026-10-25T15-09-52-674Z_3851f829-77af-4c6c-b1e6-1e223d3b815d-f3ba172f.jsonl",
];
const names = readdirSync("C:/Users/armad/Documents/reversecursor/bridge/pi-sessions").filter((n) =>
  n.includes("d4b61f57") || n.includes("3851f829"),
);
for (const name of names) {
  if (!name.endsWith(".jsonl")) continue;
  const full = path.join("C:/Users/armad/Documents/reversecursor/bridge/pi-sessions", name);
  const lines = readFileSync(full, "utf8").split(/\n/).filter(Boolean);
  const tools = [];
  let model = "";
  let provider = "";
  let thinking = "";
  let errors = 0;
  let userCopies = 0;
  let assistant = 0;
  const roles = {};
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const type = row.type || row.role || "";
    roles[type] = (roles[type] || 0) + 1;
    const msg = row.message || row;
    const role = msg.role || row.role || "";
    if (role === "user" || type === "user") userCopies += 1;
    if (role === "assistant" || type === "assistant") assistant += 1;
    const m = msg.model || row.model || msg.modelId;
    if (m) model = String(m);
    const p = msg.provider || row.provider;
    if (p) provider = String(p);
    const t = msg.thinkingLevel || row.thinkingLevel || msg.thinking;
    if (t) thinking = String(t);
    const calls = msg.tool_calls || msg.toolCalls || row.toolCalls || [];
    if (Array.isArray(calls)) {
      for (const call of calls) {
        const n = call?.name || call?.function?.name || call?.toolName;
        if (n) tools.push(String(n));
      }
    }
    if (msg.errorMessage || row.errorMessage) errors += 1;
    const content = JSON.stringify(msg.content || msg.parts || "");
    if (content.includes("tool") && (role === "assistant" || type === "message")) {
      const blocks = msg.content || msg.parts || [];
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block?.type === "tool_use" || block?.type === "toolCall") {
            tools.push(String(block.name || block.toolName || "tool"));
          }
        }
      }
    }
  }
  console.log("---", name);
  console.log("lines", lines.length, "roles", JSON.stringify(roles));
  console.log("model", model, "provider", provider, "thinking", thinking);
  console.log("userRows", userCopies, "assistantRows", assistant, "errors", errors);
  console.log("tools", tools.join(",") || "(none)");
}
void wanted;
