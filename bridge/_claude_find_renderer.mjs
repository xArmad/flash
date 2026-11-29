import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const root = process.env.TEMP + "\\claude-asar\\.vite\\renderer";
const needles = ["chat_conversations", "completion", "claude-sonnet-5-5"];
function walk(dir, out, depth) {
  if (depth > 3) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out, depth + 1);
    else if (name.endsWith(".js") && st.size < 40_000_000) out.push(path);
  }
}
const files = [];
walk(root, files, 0);
console.log("files", files.length);
const hits = {};
for (const needle of needles) hits[needle] = [];
for (const path of files) {
  const text = readFileSync(path, "utf8");
  for (const needle of needles) {
    const at = text.indexOf(needle);
    if (at >= 0 && hits[needle].length < 6) hits[needle].push(path.split("\\").slice(-2).join("/") + "@" + at);
  }
}
console.log(JSON.stringify(hits, null, 2));
