import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = "a295e387-cab5-4ac9-b352-22b0893cfe9f";
const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`);
if (!row) {
  console.log("no composer");
  process.exit(0);
}
const meta = JSON.parse(row.value);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
for (const header of meta.fullConversationHeadersOnly || []) {
  const bubbleRow = get.get(`bubbleId:${cid}:${header.bubbleId}`);
  if (!bubbleRow) continue;
  const bubble = JSON.parse(bubbleRow.value);
  const tool = bubble.toolFormerData;
  if (!tool || tool.name !== "run_terminal_command_v2") continue;
  const blob = typeof tool.result === "string" ? tool.result : JSON.stringify(tool.result || "");
  console.log("status", tool.status);
  console.log("hasMark", blob.includes("ANDMARK-20261025"));
  console.log("hasTokenError", blob.includes("is not a valid statement separator"));
  console.log("slice", blob.replace(/\s+/g, " ").slice(0, 280));
}
