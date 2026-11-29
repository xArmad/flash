import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("C:\\Users\\armad\\.cursor-byok-v3\\cursor-byok.db", { readOnly: true });
const cols = db.prepare("pragma table_info(model_configs)").all();
for (const col of cols) console.log(`${col.name}\t${col.type}\tnotnull=${col.notnull}`);
const row = db.prepare("select model_hash, display_name, model_id, model_type, base_url, openai_endpoint, use_full_url, group_name, sort_order, length(api_key) as key_len, length(custom_headers_json) as header_len, tooltip_data from model_configs").get();
console.log(JSON.stringify(row));
