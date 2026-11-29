import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.TEMP + "\\claude-cookies-copy", { readOnly: true });
const rows = db.prepare("select host_key, name, length(encrypted_value) as n, length(value) as v from cookies").all();
for (const row of rows) console.log(`${row.host_key}\t${row.name}\tenc=${row.n}\tplain=${row.v}`);
