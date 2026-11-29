import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const dir = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions";
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".jsonl"))
  .map((name) => ({ name, mtime: statSync(path.join(dir, name)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime)
  .slice(0, 25);

const interesting = [];
for (const file of files) {
  const text = readFileSync(path.join(dir, file.name), "utf8");
  let cwd = "";
  let model = "";
  let level = "";
  let errors = 0;
  let tools = 0;
  let thinkChars = 0;
  let reasoning = 0;
  let assistants = 0;
  const toolNames = [];
  const flags = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.cwd) cwd = row.cwd;
    if (row.modelId) model = row.modelId;
    if (row.type === "thinking_level_change") level = row.thinkingLevel || level;
    const msg = row.message || {};
    if (msg.model) model = msg.model;
    if (msg.thinkingLevel) level = msg.thinkingLevel;
    if (msg.role === "assistant") {
      assistants += 1;
      reasoning += Number(msg.usage?.reasoning) || 0;
      const stop = msg.stopReason || msg.errorMessage || "";
      if (stop && stop !== "stop" && stop !== "toolUse") flags.push(String(stop).slice(0, 80));
    }
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    for (const block of blocks) {
      if (block?.type === "thinking") thinkChars += String(block.thinking || "").length;
      if (block?.type === "toolCall" || block?.type === "tool_use") {
        tools += 1;
        toolNames.push(block.name || "?");
      }
      if (block?.type === "toolResult" || block?.type === "tool_result") {
        if (block.isError) errors += 1;
      }
    }
    if (row.type === "custom" || row.type === "error") flags.push(row.type);
    const blob = JSON.stringify(row);
    if (/isError":true/.test(blob)) errors += 1;
    if (/ENOENT|provider error|Pi slot failed|ReferenceError/.test(blob) && msg.role !== "user") {
      flags.push("err-text");
    }
  }
  if (errors || flags.length || (level === "high" && thinkChars === 0 && assistants)) {
    interesting.push({
      when: new Date(file.mtime).toISOString(),
      name: file.name.slice(0, 42),
      cwd: cwd.split(/[\\/]/).slice(-1)[0],
      model,
      level,
      assistants,
      tools,
      errors,
      thinkChars,
      reasoning,
      names: [...new Set(toolNames)].slice(0, 8).join(","),
      flags: [...new Set(flags)].slice(0, 4).join(","),
    });
  }
}
for (const row of interesting) {
  console.log([row.when, row.cwd, row.level, "tools=" + row.tools, "err=" + row.errors, "think=" + row.thinkChars, "reason=" + row.reasoning, row.names, row.flags, row.name].join(" | "));
}
console.log("--- calls ---");
const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
const calls = db.prepare(`
  SELECT created_at_ms, display_name, status, reasoning_effort, error_kind, substr(error_message, 1, 120) AS err
  FROM llm_calls
  WHERE status != 'completed' OR error_message IS NOT NULL
  ORDER BY created_at_ms DESC
  LIMIT 15
`).all();
for (const call of calls) {
  console.log([new Date(Number(call.created_at_ms)).toISOString(), call.display_name, call.status, "effort=" + call.reasoning_effort, call.error_kind || "", call.err || ""].join(" | "));
}
