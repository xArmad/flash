import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const inbox = "C:/Users/armad/AppData/Local/StudioMirror/cursor-prompt-inbox-v3.jsonl";
const row = {
  id: randomUUID(),
  text: "Read public/index.html. Reply with only the first heading text. Do not edit any file. Mark this request THINKMARK-20261025.",
  projectRoot: "C:\\Users\\armad\\Documents\\flash-testbed",
  autoSubmit: true,
  openInNewTab: true,
  skipFocus: true,
  ts: Date.now(),
};
appendFileSync(inbox, JSON.stringify(row) + "\n", "utf8");
console.log(row.id);
