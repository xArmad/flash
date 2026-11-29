import fs from "node:fs";

const file = "C:\\Users\\armad\\Documents\\reversecursor\\bridge\\pi-sessions\\2026-10-26T04-52-08-335Z_a295e387-cab5-4ac9-b352-22b0893cfe9f-f3ba172f.jsonl";
const deadline = Date.now() + 120000;
let result = "";
let isError = null;
while (Date.now() < deadline) {
  const lines = fs.readFileSync(file, "utf8").split(/\n/).filter(Boolean);
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const message = row.message;
    if (message?.role !== "toolResult") continue;
    isError = message.isError === true;
    result = typeof message.content === "string" ? message.content : JSON.stringify(message.content || "");
  }
  if (result) break;
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
console.log("isError", isError);
console.log("resultHasMark", result.includes("ANDMARK-20261025"));
console.log("result", result.replace(/\s+/g, " ").slice(0, 500));
if (!result.includes("ANDMARK-20261025") || isError) process.exit(1);
