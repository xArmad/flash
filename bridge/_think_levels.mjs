import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const dir = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions";
const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
const hits = [];
for (const name of files) {
  const full = path.join(dir, name);
  const text = readFileSync(full, "utf8");
  if (!text.includes('"thinkingLevel":"high"') && !text.includes("2026-10-26T02-30")) continue;
  let level = null;
  let reasoning = null;
  let model = null;
  let cwd = null;
  let when = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === "session" || row.type === "model_change") {
      model = row.modelId || row.model || model;
      cwd = row.cwd || cwd;
      when = row.timestamp || when;
    }
    if (row.type === "thinking_level_change") level = row.thinkingLevel;
    if (row.message?.role === "assistant") {
      level = row.message.thinkingLevel || level;
      reasoning = row.message.usage?.reasoning ?? reasoning;
      when = row.timestamp || when;
    }
  }
  if (name.includes("2026-10-26T02-30") || level === "high" || String(reasoning) !== "0") {
    hits.push({ name, when, level, reasoning, model, cwd });
  }
}
hits.sort((a, b) => String(b.when).localeCompare(String(a.when)));
for (const hit of hits.slice(0, 15)) {
  console.log([hit.when, hit.level, "reason=" + hit.reasoning, hit.model, hit.cwd, hit.name].join(" | "));
}
