import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = process.argv[2];
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const order = (meta.fullConversationHeadersOnly || []).map((header) => header.bubbleId);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
for (const bid of order) {
  const row = get.get(`bubbleId:${cid}:${bid}`);
  if (!row) continue;
  const bubble = JSON.parse(row.value);
  const tool = bubble.toolFormerData;
  if (!tool?.name) continue;
  if (tool.status === "completed" && !String(tool.name).includes("Ask") && tool.name !== "readTodosToolCall") continue;
  if (tool.status === "completed" && tool.name !== "ask_question") continue;
  const result = String(tool.result || "").replace(/\s+/g, " ").slice(0, 220);
  const params = String(tool.params || tool.rawArgs || "").replace(/\s+/g, " ").slice(0, 120);
  console.log("---");
  console.log(tool.name, tool.status);
  console.log("params", params);
  console.log("result", result);
}
