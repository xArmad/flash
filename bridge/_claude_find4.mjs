import { readFileSync } from "node:fs";
const text = readFileSync(process.env.TEMP + "\\claude-asar\\.vite\\build\\index.chunk-CIsKxfLj.js", "utf8");
const needles = ["/chat_conversations", "completion", "model:\"claude", "claude-sonnet-5-5"];
for (const needle of needles) {
  let from = 0;
  let n = 0;
  console.log("\n## " + needle);
  while (n < 8) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    const slice = text.slice(at, at + 180).replace(/\s+/g, " ");
    if (needle !== "completion" || slice.includes("chat") || slice.includes("org") || slice.includes("model")) {
      console.log(n, at, slice);
      n++;
    }
    from = at + needle.length;
    if (needle === "completion" && from > at + 5000000 && n === 0) break;
  }
}
