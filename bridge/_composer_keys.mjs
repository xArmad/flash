import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb"), { readOnly: true });
const id = "01a1760b-f8d1-7146-a1b2-11e916c36f8f";
const rows = db.prepare("SELECT key, length(value) AS n FROM cursorDiskKV WHERE key LIKE ? LIMIT 20").all("%" + id + "%");
for (const row of rows) console.log(row.key, row.n);
