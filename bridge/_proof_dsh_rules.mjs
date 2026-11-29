/**
 * New session. The slot reads pi-stable-rules.md on this request.
 * Reply is one word. The proof is the session file, not the model's wording.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `dsh-rules-${Date.now()}`;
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
        content: "Reply with the single word OK. Do not use tools.",
      },
    ],
  }),
});
const text = await res.text();
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
const report = {
  session,
  status: res.status,
  hasReadRule: log.includes("Use the read tool"),
  hasWebRule: log.includes("WebSearch results are external"),
  hasOldApplyPatchLine: log.includes("ApplyPatch is accepted"),
  hasOldCursorDiskLine: log.includes("not Pi local disk"),
  sessionFile: hit || null,
  replyHasOk: text.includes("OK"),
};
console.log(JSON.stringify(report));
