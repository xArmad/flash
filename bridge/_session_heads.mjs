import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const files = process.argv.slice(2);
for (const file of files) {
  console.log("\n==", file.split(/[\\/]/).pop());
  const rl = createInterface({ input: createReadStream(file) });
  let n = 0;
  for await (const line of rl) {
    n += 1;
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === "message" && row.message?.role === "user") {
      console.log(n, "user", "chars", JSON.stringify(row.message.content).length);
      continue;
    }
    if (row.type === "message" && row.message?.role === "assistant") {
      const msg = row.message;
      const blocks = (msg.content || []).map((block) => block.type + ":" + String(block.text || block.thinking || "").length);
      console.log(n, "assistant", "level", msg.thinkingLevel, "reasoning", msg.usage?.reasoning, "blocks", blocks.join(","));
      continue;
    }
    const brief = { type: row.type };
    for (const key of ["thinkingLevel", "modelId", "provider", "cwd", "timestamp"]) {
      if (row[key] != null) brief[key] = row[key];
    }
    console.log(n, JSON.stringify(brief));
    if (n > 12) break;
  }
}
