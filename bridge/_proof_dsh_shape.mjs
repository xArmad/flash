/**
 * One new session. System message must carry the harness tool shape.
 * edit no longer refuses an unread path. old_string is the guard.
 * The session must not contain "file has not been read" for this edit.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `dsh-shape-${Date.now()}`;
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
          "Call the edit tool exactly once. file_path is C:/no-such-dsh-observe.txt. old_string is a. new_string is b. Do not call read. Do not call any other tool.",
      },
    ],
  }),
});
const body = await res.text();
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
const system = log.split("\n").find((line) => line.includes('"role":"system"')) || "";
const report = {
  session,
  status: res.status,
  preambleHasReadRule: system.includes("Use the read tool"),
  userHasStableRules: log.includes("<stable_rules>"),
  toolReadFilePath: system.includes('"name":"read"') && system.includes("file_path"),
  toolEditOldString: system.includes('"name":"edit"') && system.includes("old_string"),
  toolGrepName: system.includes('"name":"grep"'),
  toolGlobName: system.includes('"name":"glob"'),
  toolWebSearch: system.includes('"name":"web_search"'),
  editGuardRemoved: !log.includes("file has not been read"),
  sawEditCall: log.includes('"name":"edit","arguments"') || body.includes('"name":"edit"'),
  sessionFile: hit || null,
};
console.log(JSON.stringify(report));
if (!report.editGuardRemoved || !report.sawEditCall) process.exit(1);
