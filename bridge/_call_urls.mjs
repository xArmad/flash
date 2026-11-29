import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
const rows = db.prepare(`
  SELECT created_at_ms, display_name, model_id, model_hash, provider_type, request_url, reasoning_effort, status, message_count
  FROM llm_calls
  WHERE created_at_ms > ?
  ORDER BY created_at_ms DESC
  LIMIT 20
`).all(Date.parse("2026-10-25T14:00:00Z"));
for (const row of rows) {
  const when = new Date(Number(row.created_at_ms)).toISOString();
  const url = String(row.request_url || "").replace(/\/\/[^/]*@/, "//");
  console.log([when, row.display_name, row.model_id, row.model_hash, row.provider_type, "effort=" + row.reasoning_effort, row.status, "msgs=" + row.message_count, url].join(" | "));
}
