// Usage: node dump-composer.mjs <composerId>  -- prints each bubble in order: text or tool name/params/result (truncated)
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = process.argv[2];
const cut = (s, n = 300) => { s = typeof s === "string" ? s : JSON.stringify(s ?? ""); return s.length > n ? s.slice(0, n) + "…" : s; };
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const order = (meta.fullConversationHeadersOnly || []).map((h) => h.bubbleId);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
order.forEach((bid, i) => {
  const row = get.get(`bubbleId:${cid}:${bid}`);
  if (!row) return console.log(i, "missing", bid);
  const b = JSON.parse(row.value);
  const t = b.toolFormerData;
  if (t && t.name) {
    console.log(`#${i} TOOL ${t.name} [${t.status}] params=${cut(t.params ?? t.rawArgs, 400)}`);
    console.log(`     result=${cut(t.result, 500)}`);
  } else {
    console.log(`#${i} ${b.type === 1 ? "USER" : "AI"} ${cut(b.text, 400)}${b.thinking?.text ? "  [thinking " + b.thinking.text.length + "ch]" : ""}`);
  }
});
