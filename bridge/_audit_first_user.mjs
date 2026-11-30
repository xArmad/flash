// s74 audit: print the skeleton of the Nth user message in a the engine session JSONL
// (tags collapsed to their name + size) so the shape is visible without dumping
// 50 KB. Usage: node bridge/_audit_first_user.mjs <file.jsonl> [n=1]
import { readFileSync } from "node:fs";

const [file, nArg] = process.argv.slice(2);
const want = Number(nArg || 1);
let n = 0;
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const msg = row.message;
  if (msg?.role !== "user") continue;
  n += 1;
  if (n !== want) continue;
  const text = typeof msg.content === "string"
    ? msg.content
    : (msg.content || []).filter((p) => p?.type === "text").map((p) => p.text).join("\n");
  const skeleton = text.replace(/<([a-z][a-z0-9_]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g, (whole, tag) =>
    whole.length > 200 ? `<${tag} …${whole.length} chars…>` : whole);
  console.log(skeleton.length > 6000 ? `${skeleton.slice(0, 3000)}\n…\n${skeleton.slice(-2500)}` : skeleton);
  break;
}
