/**
 * The model-facing tool list is the merge of every system message
 * (pi-ai getCurrentTools). A later system entry only re-lists tools whose
 * declarations changed, so that entry alone is not the set the model sees.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXPECTED = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "glob",
  "Delete",
  "TodoWrite",
  "SwitchMode",
  "ReadLints",
  "web_search",
  "web_fetch",
  "EditNotebook",
  "GenerateImage",
  "Task",
  "CreatePlan",
  "AskQuestion",
  "CallMcpTool",
  "GetMcpTools",
  "FetchMcpResource",
  "ListMcpResources",
  "SembleSearch",
  "SembleFindRelated",
  "UpdateCurrentStep",
  "ApplyPatch",
  "Await",
  "WriteShellStdin",
  "Ls",
  "ReadTodos",
  "ReportBug",
  "SearchConversations",
  "Reflect",
  "CreateGoal",
  "SendFinalSummary",
  "UpdateGoal",
  "SendToUser",
  "SetActiveBranch",
  "ApplyAgentDiff",
  "BlameByFilePath",
  "FetchCloudAgentData",
];

const session = `tool-count-${Date.now()}`;
const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify({
    model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
    reasoning_effort: "off",
    stream: true,
    messages: [
      {
        role: "user",
        content:
          "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\nReply with the single word pong. Do not call any tool.",
      },
    ],
  }),
});
const body = await res.text();
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const names = new Set();
if (hit) {
  for (const line of readFileSync(path.join(dir, hit), "utf8").split("\n")) {
    if (!line.includes('"role":"system"')) continue;
    const message = JSON.parse(line).message;
    for (const tool of message.toolsRemoved || []) names.delete(tool.name);
    for (const tool of message.toolsAdded || []) names.add(tool.name);
  }
}
const missing = EXPECTED.filter((name) => !names.has(name));
const report = {
  session,
  status: res.status,
  done: body.includes("data: [DONE]"),
  count: names.size,
  expected: EXPECTED.length,
  missing,
  sessionFile: hit || null,
};
console.log(JSON.stringify(report));
if (res.status !== 200 || missing.length > 0 || names.size < EXPECTED.length) process.exit(1);
