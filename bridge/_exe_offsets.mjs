import { readFileSync } from "node:fs";

const buf = readFileSync("C:/Users/armad/Documents/reversecursor/bridge/vendor/cursor-byok/cursor-byok-desktop.exe");
const text = buf.toString("latin1");
const needles = [
  "max_completion_tokens",
  "reasoning_effort",
  "service_tier",
  "OpenAI Chat request body is not an object",
  "reasoning=",
];
for (const needle of needles) {
  const at = [];
  let from = 0;
  while (at.length < 8) {
    const i = text.indexOf(needle, from);
    if (i < 0) break;
    at.push(i);
    from = i + needle.length;
  }
  console.log(needle, at.join(","));
}
