import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb"), { readOnly: true });
const id = "d4b61f57-fc36-4553-871b-bfec139f9f42";
const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${id}`);
const j = JSON.parse(row.value);
for (const header of j.fullConversationHeadersOnly || []) {
  const bubbleId = header.bubbleId;
  const bubble = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`bubbleId:${id}:${bubbleId}`);
  if (!bubble) continue;
  const b = JSON.parse(bubble.value);
  const tf = b.toolFormerData;
  if (!tf || tf.name !== "edit_file_v2") continue;
  const raw = JSON.stringify(tf);
  console.log("editBytes", raw.length);
  console.log("hasFlashMark", raw.includes("FLASHMARK-20261025-A"));
  console.log("hasShout", raw.includes("shout"));
  console.log("hasBefore", /originalModelDiff|beforeContent|old_string|resultForModel/.test(raw));
  const params = tf.params || tf.rawArgs || "";
  const text = typeof params === "string" ? params : JSON.stringify(params);
  console.log("paramsHasMark", text.includes("FLASHMARK-20261025-A"));
  const result = tf.result || tf.toolResult || "";
  const resultText = typeof result === "string" ? result : JSON.stringify(result);
  console.log("resultHasMark", resultText.includes("FLASHMARK-20261025-A"));
  console.log("resultLen", resultText.length);
  console.log("resultText", resultText.slice(0, 400));
  console.log("keys", Object.keys(tf).join(","));
}
