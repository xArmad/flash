import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const root = process.env.TEMP + "\\claude-asar\\.vite\\build";
const needles = ["retry_completion", "/completion\"", "completion2", "prompt:e", "\"attachments\""];
const hits = Object.fromEntries(needles.map((n) => [n, []]));
for (const name of readdirSync(root)) {
  if (!name.endsWith(".js")) continue;
  const path = join(root, name);
  const st = statSync(path);
  if (st.size > 30_000_000) continue;
  const text = readFileSync(path, "utf8");
  for (const needle of needles) {
    const at = text.indexOf(needle);
    if (at >= 0 && hits[needle].length < 5) hits[needle].push(name + "@" + at);
  }
}
console.log(JSON.stringify(hits, null, 2));
