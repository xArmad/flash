import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = "d0c24651-0dd5-43b1-8da2-9bae1133dccb";
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
let n = 0;
for (const header of meta.fullConversationHeadersOnly || []) {
  const row = get.get(`bubbleId:${cid}:${header.bubbleId}`);
  if (!row) continue;
  const bubble = JSON.parse(row.value);
  const tool = bubble.toolFormerData;
  if (!tool || tool.name !== "run_terminal_command_v2") continue;
  const blob = JSON.stringify(tool.result || "");
  if (!/ffmpeg version|NativeCommandError|TimeoutError|exit code|exitCode/.test(blob)) continue;
  n += 1;
  if (n > 8) break;
  const flat = blob.replace(/\s+/g, " ").slice(0, 400);
  console.log("---", tool.status, "keys", tool.result && typeof tool.result === "object" ? Object.keys(tool.result).join(",") : typeof tool.result);
  console.log(flat);
}
console.log("shown", n);
