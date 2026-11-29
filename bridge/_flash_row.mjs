import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
const row = db.prepare(`
  SELECT model_id, display_name, reasoning_effort, openai_extra_params_enabled, openai_extra_params_json
  FROM model_configs
  WHERE model_id = 'deepseek-v4.1-flash'
`).get();
console.log(JSON.stringify({
  model_id: row.model_id,
  display_name: row.display_name,
  reasoning_effort: row.reasoning_effort,
  extra_enabled: row.openai_extra_params_enabled,
  extra_keys: Object.keys(JSON.parse(row.openai_extra_params_json || "{}")),
}, null, 2));
