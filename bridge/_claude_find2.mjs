import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.env.TEMP + "\\claude-asar\\.vite\\build";
const needles = [
  "append_message",
  "/completion",
  "chat_conversations/",
  "x-organization-uuid",
  "anthropic-version",
  "claude-cli/",
  "oauth-2025-04-20",
  "tokenCacheV2",
  "performOauth",
  "inference",
];
const hits = Object.fromEntries(needles.map((n) => [n, []]));
for (const name of readdirSync(root)) {
  const path = join(root, name);
  if (!name.endsWith(".js")) continue;
  let st;
  try { st = statSync(path); } catch { continue; }
  if (st.size > 40_000_000) continue;
  const text = readFileSync(path, "utf8");
  for (const needle of needles) {
    if (text.includes(needle) && hits[needle].length < 6) hits[needle].push(name + ":" + text.indexOf(needle));
  }
}
console.log(JSON.stringify(hits, null, 2));
