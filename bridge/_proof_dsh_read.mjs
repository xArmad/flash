/**
 * Two HTTP turns, the way Cursor completes a tool.
 * The second turn feeds the raw file Cursor would return.
 * The session tool result must be the harness envelope.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `dsh-read-${Date.now()}`;
const target = "C:/Users/armad/Documents/reversecursor-playground/_dsh_read_probe.txt";
const headers = {
  authorization: "Bearer pi-slot-local",
  "content-type": "application/json",
  "x-reversecursor-session": session,
};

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
const call = toolCall(first.text);
const second = call.id
  ? await post([
      {
        role: "tool",
        tool_call_id: call.id,
        content: "alpha\nbeta\n",
      },
    ])
  : { status: 0, text: "" };

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
console.log(
  JSON.stringify({
    session,
    firstStatus: first.status,
    call,
    secondStatus: second.status,
    hasPathTag: log.includes(`<path>${target}</path>`),
    hasLine1: log.includes("1: alpha"),
    hasLine2: log.includes("2: beta"),
    hasFooter: log.includes("(End of file - total 2 lines)"),
    sessionFile: hit || null,
  }),
);
