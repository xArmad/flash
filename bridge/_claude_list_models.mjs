import { DatabaseSync } from "node:sqlite";
import path from "node:path";
const db = new DatabaseSync(path.join(process.env.USERPROFILE, ".cursor-byok-v3/cursor-byok.db"), { readOnly: true });
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
console.log(tables.map((t) => t.name).join("\n"));
const modelTable = tables.map((t) => t.name).find((n) => /model/i.test(n));
if (!modelTable) process.exit(0);
const cols = db.prepare(`PRAGMA table_info(${modelTable})`).all().map((c) => c.name);
console.log("COLS", cols.join(","));
const rows = db.prepare(`SELECT * FROM ${modelTable}`).all();
for (const r of rows) {
  const safe = {};
  for (const [k, v] of Object.entries(r)) {
    if (/key|secret|token/i.test(k)) continue;
    safe[k] = typeof v === "string" && v.length > 180 ? v.slice(0, 180) : v;
  }
  console.log(JSON.stringify(safe));
}
