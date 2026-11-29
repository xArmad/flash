import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.TEMP + "\\claude-asar\\.vite\\build";
const file = process.argv[2];
const needle = process.argv[3];
const width = Number(process.argv[4] || 700);
const text = readFileSync(join(root, file), "utf8");
let from = 0;
let n = 0;
while (n < 6) {
  const at = text.indexOf(needle, from);
  if (at < 0) break;
  const start = Math.max(0, at - width);
  const end = Math.min(text.length, at + needle.length + width);
  console.log("\n--- " + n + " @" + at + " ---\n");
  console.log(text.slice(start, end));
  from = at + needle.length;
  n++;
}
