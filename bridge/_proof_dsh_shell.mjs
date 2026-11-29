/**
 * Cursor returns the Developer PowerShell banner plus the command text.
 * The tool result stored for the model must be the command text only.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `dsh-shell-${Date.now()}`;
const headers = {
  authorization: "Bearer pi-slot-local",
  "content-type": "application/json",
  "x-reversecursor-session": session,
};
const banner = [
  "**********************************************************************",
  "** Visual Studio 2026 Developer PowerShell v18.4.2",
  "** Copyright (c) 2026 Microsoft Corporation",
  "**********************************************************************",
  "",
  "REAL_OUTPUT",
].join("\n");

async function post(messages) {
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
      reasoning_effort: "off",
      stream: true,
      messages,
    }),
  });
  return { status: res.status, text: await res.text() };
}

const first = await post([
  {
    role: "user",
    content:
      "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\nCall the bash tool once. command is echo REAL_OUTPUT. Then stop.",
  },
]);
const id = first.text.match(/"id":"(call_[^"]+)"/)?.[1] || "";
const second = id
  ? await post([{ role: "tool", tool_call_id: id, content: banner }])
  : { status: 0, text: "" };
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
const toolLine = log.split("\n").find((line) => line.includes('"role":"toolResult"')) || "";
console.log(
  JSON.stringify({
    session,
    firstStatus: first.status,
    callId: id,
    secondStatus: second.status,
    modelSeesOutput: toolLine.includes("REAL_OUTPUT"),
    modelSeesBanner: toolLine.includes("Developer PowerShell"),
    sessionFile: hit || null,
  }),
);
