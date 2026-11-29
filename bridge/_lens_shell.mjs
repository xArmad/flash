import fs from "node:fs";

const file = process.argv[2];
const lines = fs.readFileSync(file, "utf8").split(/\n/);
let n = 0;
for (const line of lines) {
  if (!line.trim()) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const message = row.message;
  if (!message || message.role !== "toolResult" || message.isError !== true) continue;
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content || "");
  const flat = text.replace(/\s+/g, " ");
  const exit = flat.match(/\[exit code: [^\]]+\]/);
  n += 1;
  console.log("---", n, message.toolName || message.toolCallId || "?");
  console.log("exit", exit ? exit[0] : "none");
  console.log("head", flat.slice(0, 180));
  console.log("tail", flat.slice(-180));
}
console.log("errors", n);
