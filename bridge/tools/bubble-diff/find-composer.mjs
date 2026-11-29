// Usage: node find-composer.mjs <name substring>
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const needle = (process.argv[2] || "").toLowerCase();
const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").all();
for (const { key, value } of rows) {
  let j; try { j = JSON.parse(value); } catch { continue; }
  if (!j || !String(j.name || "").toLowerCase().includes(needle)) continue;
  console.log(key.slice(13), "|", j.name, "|", new Date(j.createdAt || 0).toISOString(), "|", j.modelConfig?.modelName ?? "", "| bubbles:", (j.fullConversationHeadersOnly || []).length);
}
