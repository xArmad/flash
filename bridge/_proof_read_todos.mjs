/**
 * ReadTodos is answered inside Pi (bridged: false). It must not be handed to
 * Cursor as a tool_call. The session log is the result.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `readtodos-${Date.now()}`;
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
          "You are now in Agent mode.\n\nWorkspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\nYou MUST call ReadTodos exactly once. No text first.",
      },
    ],
  }),
});
const toolNames = [];
let text = "";
const deadline = Date.now() + 90_000;
for await (const chunk of res.body) {
  if (Date.now() > deadline) break;
  const s = Buffer.from(chunk).toString("utf8");
  for (const line of s.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      if (d.content) text += d.content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const n = tc.function?.name || tc.name;
          if (n) toolNames.push(n);
        }
      }
    } catch {}
  }
}
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
const local =
  log.includes('"toolName":"ReadTodos"') &&
  log.includes('"bridged":false') &&
  /total_count\\":0/.test(log);
const ok = local && toolNames.length === 0;
console.log(
  JSON.stringify(
    { session, toolNames, text: text.trim().slice(0, 120), local, sessionFile: hit || null, ok },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
