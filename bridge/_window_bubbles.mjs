import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const dbPath = path.join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb");
const db = new DatabaseSync(dbPath, { readOnly: true });
const ids = [
  "d4b61f57-fc36-4553-871b-bfec139f9f42",
  "3851f829-77af-4c6c-b1e6-1e223d3b815d",
];
for (const id of ids) {
  const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${id}`);
  if (!row) {
    console.log(id, "NO_COMPOSER");
    continue;
  }
  const j = JSON.parse(row.value);
  const headers = j.fullConversationHeadersOnly || [];
  console.log("composer", id, "name", j.name || "", "model", j.modelConfig?.modelName || "", "bubbles", headers.length);
  let tools = 0;
  let withBefore = 0;
  const names = [];
  for (const header of headers) {
    const bubbleId = header.bubbleId || header.bubbleID;
    if (!bubbleId) continue;
    const bubble = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`bubbleId:${id}:${bubbleId}`);
    if (!bubble) continue;
    let b;
    try { b = JSON.parse(bubble.value); } catch { continue; }
    const tf = b.toolFormerData;
    if (!tf) continue;
    tools += 1;
    const name = tf.name || tf.tool || tf.toolCall?.name || "tool";
    names.push(String(name));
    const raw = JSON.stringify(tf);
    if (raw.includes("original") || raw.includes("before") || raw.includes("newText") || raw.includes("old_string")) withBefore += 1;
  }
  console.log("toolBubbles", tools, "withDiffWords", withBefore, "names", names.join(","));
}
