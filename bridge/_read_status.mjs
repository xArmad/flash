import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb"), { readOnly: true });
const id = "d4b61f57-fc36-4553-871b-bfec139f9f42";
const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${id}`);
const j = JSON.parse(row.value);
for (const header of j.fullConversationHeadersOnly || []) {
  const bubble = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`bubbleId:${id}:${header.bubbleId}`);
  if (!bubble) continue;
  const b = JSON.parse(bubble.value);
  const tf = b.toolFormerData;
  if (!tf) continue;
  const params = typeof tf.params === "string" ? tf.params : JSON.stringify(tf.params || {});
  const result = typeof tf.result === "string" ? tf.result : JSON.stringify(tf.result || {});
  const pathHint = (params + result).includes("no-such") ? "missing" : (params + result).includes("greet") ? "greet" : "other";
  console.log(tf.name, "status=" + tf.status, "hint=" + pathHint, "resultHasNotFound=" + result.toLowerCase().includes("not found"), "isErrorWord=" + /isError.:true|"error"/.test(result));
}
