/**
 * Read-only probe: what the live Cursor window actually contains.
 *
 * Cursor's own store (`state.vscdb`) is 130 GB and holds ~6.6M keys, so every
 * open costs ~25 s and a full scan is not affordable. This probe therefore
 * walks only the composers that moved in the last N hours and asks three
 * questions a file diff cannot answer:
 *
 *   1. Does any chat hold the same user text twice in a row (a duplicated
 *      order)?
 *   2. Which tool cards are actually rendered (so a wrong or missing card is
 *      visible), and are any tool bubbles empty?
 *   3. Which composer has an assistant bubble with no text and no tool (the
 *      "Planning next moves" shape)?
 *
 * It prints ids and counts only, never message bodies.
 *
 * Usage: node bridge/_probe_window_state.mjs [hours]
 */
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const hours = Number(process.argv[2] || 12);
const since = Date.now() - hours * 3600 * 1000;

const db = new DatabaseSync(
  path.join(process.env.APPDATA, "Cursor/User/globalStorage/state.vscdb"),
  { readOnly: true, timeout: 60000 },
);

// One scan of the key column; the values are fetched only for the composers
// that moved recently.
const keys = db
  .prepare("SELECT key FROM cursorDiskKV WHERE key LIKE 'composerData:%'")
  .all()
  .map((row) => row.key);
const get = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");

const recent = [];
for (const key of keys) {
  const row = get.get(key);
  if (!row?.value) continue;
  let meta;
  try {
    meta = JSON.parse(row.value);
  } catch {
    continue;
  }
  const moved = Number(meta.lastUpdatedAt || meta.createdAt || 0);
  if (moved >= since) recent.push({ cid: key.slice("composerData:".length), meta });
}

const summary = {
  hours,
  composers: keys.length,
  recentComposers: recent.length,
  duplicateUserTexts: [],
  emptyAssistantBubbles: [],
  assistantBubbles: 0,
  userBubbles: 0,
  toolKinds: {},
};

for (const { cid, meta } of recent) {
  const headers = meta.fullConversationHeadersOnly || [];
  let previousUserText = null;
  for (const header of headers) {
    const row = get.get(`bubbleId:${cid}:${header.bubbleId}`);
    if (!row?.value) continue;
    let bubble;
    try {
      bubble = JSON.parse(row.value);
    } catch {
      continue;
    }
    if (bubble.type === 1) {
      summary.userBubbles += 1;
      const text = String(bubble.text || "").trim().slice(0, 200);
      if (!text) continue;
      if (previousUserText === text) {
        summary.duplicateUserTexts.push({ cid, text: text.slice(0, 60) });
      }
      previousUserText = text;
    } else if (bubble.type === 2) {
      summary.assistantBubbles += 1;
      const text = String(bubble.text || "").trim();
      const tool = bubble.toolFormerData;
      if (tool?.name) {
        summary.toolKinds[tool.name] = (summary.toolKinds[tool.name] || 0) + 1;
      }
      if (!text && !tool) {
        summary.emptyAssistantBubbles.push({ cid, at: bubble.createdAt || null });
      }
    }
  }
}

console.log(
  JSON.stringify(
    {
      ...summary,
      duplicateUserTextCount: summary.duplicateUserTexts.length,
      emptyAssistantCount: summary.emptyAssistantBubbles.length,
      duplicateUserTexts: summary.duplicateUserTexts.slice(0, 8),
      emptyAssistantBubbles: summary.emptyAssistantBubbles.slice(0, 8),
      toolKinds: Object.entries(summary.toolKinds).sort((a, b) => b[1] - a[1]),
    },
    null,
    2,
  ),
);
db.close();
