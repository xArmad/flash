import { readFileSync } from "node:fs";
const text = readFileSync(process.env.TEMP + "\\claude-asar\\.vite\\build\\index.chunk-CIsKxfLj.js", "utf8");
const needle = "tool_result";
let from = 0;
let n = 0;
while (n < 6) {
  const at = text.indexOf(needle, from);
  if (at < 0) break;
  console.log("\n@" + at + "\n" + text.slice(at - 120, at + 200).replace(/\s+/g, " "));
  from = at + needle.length;
  n++;
}
