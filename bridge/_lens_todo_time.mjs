import { DatabaseSync } from "node:sqlite";
import path from "node:path";
const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = "d0c24651-0dd5-43b1-8da2-9bae1133dccb";
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
for (const header of meta.fullConversationHeadersOnly || []) {
  const row = get.get(`bubbleId:${cid}:${header.bubbleId}`);
  if (!row) continue;
  const bubble = JSON.parse(row.value);
  const tool = bubble.toolFormerData;
  if (!tool || tool.name !== "readTodosToolCall") continue;
  console.log(tool.status, bubble.createdAt || "");
}
