import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const inbox = path.join(process.env.LOCALAPPDATA, "StudioMirror", "cursor-prompt-inbox-v3.jsonl");
const id = crypto.randomUUID();
const mark = "DEEPMARK-20261026";
fs.appendFileSync(inbox, JSON.stringify({
  id,
  projectRoot: "C:\\Users\\armad\\Documents\\flash-testbed",
  text: `Reply with exactly ${mark}. Do not use tools. Do not edit files.`,
  autoSubmit: true,
  openInNewTab: true,
}) + "\n");
console.log("sent", id);
const dir = "C:\\Users\\armad\\Documents\\reversecursor\\bridge\\pi-sessions";
const started = Date.now();
const deadline = started + 120000;
let found = "";
while (Date.now() < deadline) {
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(dir, name);
    if (fs.statSync(full).mtimeMs < started - 2000) continue;
    const body = fs.readFileSync(full, "utf8");
    if (!body.includes(mark)) continue;
    let assistant = false;
    let level = "";
    for (const line of body.split(/\n/)) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const message = row.message;
      if (message?.role !== "assistant") continue;
      const text = JSON.stringify(message.content || "");
      if (text.includes(mark)) assistant = true;
      if (message.thinkingLevel) level = message.thinkingLevel;
    }
    if (assistant) {
      found = full;
      console.log("level", level);
      break;
    }
  }
  if (found) break;
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!found) process.exit(1);
console.log("session", path.basename(found));
