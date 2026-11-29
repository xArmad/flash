import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";

const id = "2f7e19e8-dc6e-48bb-9d28-10b7e17f7ca3";
const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb"), { readOnly: true });
const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${id}`);
if (!row) {
  console.log("NO_COMPOSER");
} else {
  const j = JSON.parse(row.value);
  console.log("name", j.name || "", "model", j.modelConfig?.modelName || "", "bubbles", (j.fullConversationHeadersOnly || []).length);
  const names = [];
  for (const header of j.fullConversationHeadersOnly || []) {
    const bubble = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`bubbleId:${id}:${header.bubbleId}`);
    if (!bubble) continue;
    const b = JSON.parse(bubble.value);
    if (b.toolFormerData?.name) names.push(b.toolFormerData.name + ":" + b.toolFormerData.status);
  }
  console.log(names.join(","));
}
const raw = readFileSync("C:/Users/armad/Documents/reversecursor/bridge/pi-sessions/2026-10-25T15-14-44-388Z_2f7e19e8-dc6e-48bb-9d28-10b7e17f7ca3--anthropic-f3ba172f.jsonl", "utf8");
console.log("signatureCount", (raw.match(/signature/g) || []).length);
console.log("thinkingBlocks", (raw.match(/"type":"thinking"/g) || []).length);
console.log("goModel", raw.includes("deepseek-v4.1-flash"));
