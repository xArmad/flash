import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const inbox = path.join(process.env.LOCALAPPDATA, "StudioMirror", "cursor-prompt-inbox-v3.jsonl");
const id = crypto.randomUUID();
const text = "Run exactly one shell command, then stop. Do not edit any file. Do not read any file. Pass this command to the shell exactly as written, including the && characters: cd /c/Users/armad/Documents/flash-testbed && node -e \"console.log('ANDMARK-20261025')\". Reply with the text the command printed.";
const row = {
  id,
  projectRoot: "C:\\Users\\armad\\Documents\\flash-testbed",
  text,
  autoSubmit: true,
  openInNewTab: true,
};
fs.appendFileSync(inbox, JSON.stringify(row) + "\n");
console.log("sent", id);

const dir = "C:\\Users\\armad\\Documents\\reversecursor\\bridge\\pi-sessions";
const started = Date.now();
const deadline = started + 120000;
let found = "";
while (Date.now() < deadline) {
  const names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  for (const name of names) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.mtimeMs < started - 2000) continue;
    const body = fs.readFileSync(full, "utf8");
    if (body.includes("ANDMARK-20261025")) {
      found = full;
      break;
    }
  }
  if (found) {
    const stat = fs.statSync(found);
    if (Date.now() - stat.mtimeMs > 4000) break;
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
if (!found) {
  console.log("no session");
  process.exit(1);
}
console.log("session", path.basename(found));
const lines = fs.readFileSync(found, "utf8").split(/\n/).filter(Boolean);
let command = "";
let isError = null;
let result = "";
for (const line of lines) {
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const message = row.message;
  if (!message) continue;
  if (message.role === "assistant" && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === "toolCall" && block.name === "bash") {
        command = String(block.arguments?.command || "");
      }
    }
  }
  if (message.role === "toolResult") {
    isError = message.isError === true;
    result = typeof message.content === "string" ? message.content : JSON.stringify(message.content || "");
  }
}
console.log("isError", isError);
console.log("commandHasAnd", command.includes("&&"));
console.log("commandHasWindowsPath", command.includes("C:\\Users\\armad\\Documents\\flash-testbed"));
console.log("resultHasMark", result.includes("ANDMARK-20261025"));
console.log("resultTail", result.replace(/\s+/g, " ").slice(-180));
if (!result.includes("ANDMARK-20261025") || isError) process.exit(1);
