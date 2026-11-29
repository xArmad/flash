import { readFileSync } from "node:fs";
const buf = readFileSync("C:/Users/armad/Documents/reversecursor/bridge/vendor/cursor-byok/cursor-byok-desktop.exe");
const text = buf.toString("latin1");
const needle = "reasoning_effort";
let from = 0;
let n = 0;
while (n < 12) {
  const i = text.indexOf(needle, from);
  if (i < 0) break;
  const start = Math.max(0, i - 80);
  const end = Math.min(text.length, i + needle.length + 80);
  const slice = text.slice(start, end).replace(/[^\x20-\x7e]/g, ".");
  console.log("\n@" + i);
  console.log(slice);
  from = i + needle.length;
  n += 1;
}
