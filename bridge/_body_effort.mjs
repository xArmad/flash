import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
console.log("tables", tables.filter((name) => name.includes("llm")).join(","));

const calls = db.prepare(`
  SELECT call_id, created_at_ms, display_name, model_id, reasoning_effort, status, detailed
  FROM llm_calls
  ORDER BY created_at_ms DESC
  LIMIT 8
`).all();

for (const call of calls) {
  const when = new Date(Number(call.created_at_ms)).toISOString();
  let body = null;
  try {
    body = db.prepare("SELECT body_json FROM llm_call_requests WHERE call_id = ?").get(call.call_id);
  } catch (error) {
    console.log("request table", error.message);
    break;
  }
  let model = null;
  let effort = null;
  let keys = [];
  if (body?.body_json) {
    const parsed = JSON.parse(body.body_json);
    model = parsed.model ?? null;
    effort = parsed.reasoning_effort ?? null;
    keys = Object.keys(parsed).filter((key) => key !== "messages" && key !== "tools");
  }
  console.log([
    when,
    call.display_name,
    "spec=" + call.reasoning_effort,
    "detailed=" + call.detailed,
    "bodyModel=" + model,
    "bodyEffort=" + effort,
    "keys=" + keys.join(","),
  ].join(" | "));
}
