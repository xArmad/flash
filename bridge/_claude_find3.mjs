import { readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.TEMP + "\\claude-asar\\.vite\\build";
const text = readFileSync(join(root, process.argv[2]), "utf8");
const needle = process.argv[3];
let from = 0;
let n = 0;
while (n < 12) {
  const at = text.indexOf(needle, from);
  if (at < 0) break;
  const slice = text.slice(Math.max(0, at - 80), at + 80).replace(/\s+/g, " ");
  console.log(n, at, slice);
  from = at + needle.length;
  n++;
}
