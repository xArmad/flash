import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = process.argv[2];
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const order = (meta.fullConversationHeadersOnly || []).map((header) => header.bubbleId);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
const counts = new Map();
for (const bid of order) {
  const row = get.get(`bubbleId:${cid}:${bid}`);
  if (!row) continue;
  const bubble = JSON.parse(row.value);
  const tool = bubble.toolFormerData;
  if (!tool?.name) continue;
  const key = tool.name + ":" + (tool.status || "?");
  counts.set(key, (counts.get(key) || 0) + 1);
}
const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
for (const [key, count] of rows) console.log(count, key);
