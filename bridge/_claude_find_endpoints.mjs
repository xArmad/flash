import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.env.TEMP + "\\claude-asar";
const needles = [
  "platform.claude.com/v1/oauth/token",
  "api.anthropic.com/v1/messages",
  "claude.ai/api",
  "oauth/authorize",
  "sk-ant-oat",
  "user:inference",
  "/chat_conversations",
  "sessionKey",
];
const hits = Object.fromEntries(needles.map((n) => [n, []]));

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) { walk(path); continue; }
    if (!name.endsWith(".js") || st.size > 40_000_000) continue;
    let text;
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    for (const needle of needles) {
      if (text.includes(needle) && hits[needle].length < 8) hits[needle].push(name);
    }
  }
}
walk(root);
console.log(JSON.stringify(hits, null, 2));
