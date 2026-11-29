import { readFileSync } from "node:fs";
const path = process.argv[2];
const text = readFileSync(path, "utf8");
const lines = text.split(/\n/).filter(Boolean);
let thinking = 0;
let signatures = 0;
let emptySignatures = 0;
let tools = [];
let providers = new Set();
for (const line of lines) {
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const blob = JSON.stringify(row);
  if (blob.includes("thinkingSignature")) {
    thinking += 1;
    const matches = blob.match(/"thinkingSignature":"(.*?)"/g) || [];
    for (const match of matches) {
      const value = match.slice(20, -1);
      if (value) signatures += 1;
      else emptySignatures += 1;
    }
  }
  if (row.provider) providers.add(row.provider);
  if (row.message?.provider) providers.add(row.message.provider);
  if (row.model) providers.add("model:" + row.model);
  if (row.message?.model) providers.add("model:" + row.message.model);
}
console.log(JSON.stringify({ lines: lines.length, thinking, signatures, emptySignatures, providers: [...providers] }));
