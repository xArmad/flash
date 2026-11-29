/**
 * Two-step read: Cursor returns a file bigger than the harness window.
 * The session tool result must cap the window and must not say end of file.
 * Then an edit success must be the harness sentence, not the raw diff.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `dsh-window-${Date.now()}`;
const target = "C:/Users/armad/Documents/reversecursor-playground/_dsh_read_window.txt";
const blob = "UNIQUE_DIFF_BLOB_SHOULD_NOT_LEAK";
const headers = {
  authorization: "Bearer pi-slot-local",
  "content-type": "application/json",
  "x-reversecursor-session": session,
};

const longLine = "A".repeat(2500);
const wide = Array.from({ length: 700 }, () => "B".repeat(100));
const rawFile = [longLine, ...wide].join("\n") + "\n";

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
  const text = await res.text();
  return { status: res.status, text };
}

function toolCall(text) {
  const id = text.match(/"id":"(call_[^"]+)"/);
  const name = text.match(/"name":"(read|edit|write)"/);
  return { id: id?.[1] || "", name: name?.[1] || "" };
}

const first = await post([
  {
    role: "user",
    content: `Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\nCall the read tool once on file_path ${target}. Then stop.`,
  },
]);
const readCall = toolCall(first.text);
const second = readCall.id
  ? await post([{ role: "tool", tool_call_id: readCall.id, content: rawFile }])
  : { status: 0, text: "" };

const third = await post([
  {
    role: "user",
    content: `Call the edit tool once on file_path ${target} with old_string alpha and new_string beta. Then stop.`,
  },
]);
const editCall = toolCall(third.text);
const fourth = editCall.id
  ? await post([{ role: "tool", tool_call_id: editCall.id, content: blob }])
  : { status: 0, text: "" };

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
const suffix = "... (line truncated to 2000 chars)";
console.log(
  JSON.stringify({
    session,
    firstStatus: first.status,
    readCall,
    secondStatus: second.status,
    thirdStatus: third.status,
    editCall,
    fourthStatus: fourth.status,
    hasTruncatedLine: log.includes(`1: ${"A".repeat(2000)}${suffix}`),
    hasRawLongLine: log.includes(longLine),
    hasOutputCapped: log.includes("Output capped. Showing lines 1-"),
    hasFalseEnd: log.includes("End of file"),
    hasEditSentence: log.includes(`The file ${target} has been updated successfully.`),
    leakedDiff: log.includes(blob),
    sessionFile: hit || null,
  }),
);
