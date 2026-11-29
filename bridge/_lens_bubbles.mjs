import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
const ids = process.argv.slice(2);
for (const cid of ids) {
  const metaRow = get.get(`composerData:${cid}`);
  if (!metaRow) {
    console.log(cid, "no composer");
    continue;
  }
  const meta = JSON.parse(metaRow.value);
  const order = (meta.fullConversationHeadersOnly || []).map((header) => header.bubbleId);
  let user = 0;
  let ai = 0;
  let thinkingBubbles = 0;
  let thinkingChars = 0;
  const tools = [];
  for (const bid of order) {
    const row = get.get(`bubbleId:${cid}:${bid}`);
    if (!row) continue;
    const bubble = JSON.parse(row.value);
    const tool = bubble.toolFormerData;
    if (tool?.name) {
      tools.push(tool.name + ":" + (tool.status || "?"));
      continue;
    }
    if (bubble.type === 1) user += 1;
    else ai += 1;
    const text = bubble.thinking?.text || "";
    if (text) {
      thinkingBubbles += 1;
      thinkingChars += text.length;
    }
  }
  console.log([
    cid.slice(0, 8),
    "bubbles=" + order.length,
    "user=" + user,
    "ai=" + ai,
    "thinkingBubbles=" + thinkingBubbles,
    "thinkingChars=" + thinkingChars,
    "tools=" + tools.slice(-12).join(","),
  ].join(" | "));
}
