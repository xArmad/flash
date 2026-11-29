import { readFileSync } from "node:fs";
const path = process.argv[2];
const lines = readFileSync(path, "utf8").split(/\n/).filter(Boolean);
const out = [];
for (const line of lines) {
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const role = row.role || row.message?.role || row.type || "";
  const provider = row.provider || row.message?.provider || "";
  const model = row.model || row.message?.model || "";
  const content = row.content || row.message?.content;
  const kinds = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const kind = block.type || "obj";
      if (kind === "toolCall" || kind === "tool_use" || kind === "toolUse") {
        kinds.push((block.name || block.toolName || "tool") + ":" + (block.id || "").slice(0, 8));
      } else if (kind === "thinking") {
        kinds.push("thinking:" + (block.thinkingSignature ? "sig" : "nosig") + ":" + String(block.thinking || "").length);
      } else if (kind === "text") {
        kinds.push("text:" + String(block.text || "").length);
      } else {
        kinds.push(kind);
      }
    }
  } else if (typeof content === "string") {
    kinds.push("str:" + content.length);
  }
  out.push({ role, provider, model, kinds });
}
console.log(JSON.stringify(out, null, 2));
