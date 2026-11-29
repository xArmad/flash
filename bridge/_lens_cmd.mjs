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
  const blob = typeof tool.result === "string" ? tool.result : JSON.stringify(tool.result || "");
  if (!blob.includes("The token") && !blob.includes("cd /c") && !blob.includes("ffmpeg version")) continue;
  let params = {};
  try { params = JSON.parse(tool.params || "{}"); } catch { params = {}; }
  const command = String(params.command || params.commandDescription || "").replace(/\s+/g, " ").slice(0, 240);
  n += 1;
  console.log("---", n);
  console.log("cmd", command);
  const out = blob.replace(/\s+/g, " ");
  const at = out.search(/The token|cd \/c|ffmpeg version/);
  console.log("out", out.slice(Math.max(0, at - 40), at + 120));
}
