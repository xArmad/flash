import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = "d0c24651-0dd5-43b1-8da2-9bae1133dccb";
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
const hits = new Map();
let shells = 0;
for (const header of meta.fullConversationHeadersOnly || []) {
  const row = get.get(`bubbleId:${cid}:${header.bubbleId}`);
  if (!row) continue;
  const bubble = JSON.parse(row.value);
  const tool = bubble.toolFormerData;
  if (!tool || tool.name !== "run_terminal_command_v2") continue;
  shells += 1;
  const blob = typeof tool.result === "string" ? tool.result : JSON.stringify(tool.result || "");
  const marks = [
    "cd /c",
    "&&",
    "The token",
    "NativeCommandError",
    "is not recognized",
    "ParserError",
    "ffmpeg version",
    "exit code",
  ];
  for (const mark of marks) {
    if (blob.includes(mark)) hits.set(mark, (hits.get(mark) || 0) + 1);
  }
}
console.log("shells", shells);
for (const [mark, count] of hits) console.log(count, mark);
