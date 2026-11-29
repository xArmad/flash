import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const db = new DatabaseSync(path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"), { readOnly: true });
const cid = "d0c24651-0dd5-43b1-8da2-9bae1133dccb";
const meta = JSON.parse(db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${cid}`).value);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
for (const header of meta.fullConversationHeadersOnly || []) {
  const row = get.get(`bubbleId:${cid}:${header.bubbleId}`);
  if (!row) continue;
  const bubble = JSON.parse(row.value);
  const tool = bubble.toolFormerData;
  if (!tool || !String(tool.name).includes("Ask")) continue;
  let params;
  try { params = JSON.parse(tool.params || tool.rawArgs || "{}"); } catch { params = {}; }
  const tools = params.tools || [];
  const first = tools[0] || {};
  let inner = {};
  try { inner = JSON.parse(first.parameters || "{}"); } catch { inner = first; }
  const questions = inner.questions || params.questions || [];
  const shape = questions.map((question) => ({
    keys: Object.keys(question),
    optionKeys: (question.options || []).slice(0, 2).map((option) => Object.keys(option)),
  }));
  console.log(tool.status, "created", bubble.createdAt || bubble.timingInfo || "", JSON.stringify(shape));
}
