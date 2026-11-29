import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
const cols = db.prepare("PRAGMA table_info(llm_calls)").all().map((row) => row.name);
console.log(cols.join(","));
const rows = db.prepare(`
  SELECT created_at_ms, model_id, display_name, reasoning_effort, fast, status
  FROM llm_calls
  ORDER BY created_at_ms DESC
  LIMIT 12
`).all();
for (const row of rows) {
  const when = new Date(Number(row.created_at_ms)).toISOString();
  console.log([when, row.display_name, row.model_id, "effort=" + row.reasoning_effort, "fast=" + row.fast, row.status].join(" | "));
}
