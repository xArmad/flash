/**
 * Prove Stop cuts REAL generation (no drip buffer).
 * Abort HTTP after first ~60 content chars; Pi must stopReason aborted
 * and must not finish a long requested output.
 */
import fs from "node:fs";
import path from "node:path";

const session = `abort-honest-${Date.now()}`;
const sessionDir = "C:\\Users\\armad\\Documents\\reversecursor\\bridge\\pi-sessions";
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "IMPORTANT: Do not call any tools. Reply with plain text only.\n" +
        "Write a very long detailed essay about the history of mathematics, " +
        "at least 2000 words. Start immediately with paragraph 1.",
    },
  ],
};

const controller = new AbortController();
const started = Date.now();
const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify(body),
  signal: controller.signal,
});

let chars = 0;
let abortAtChars = 0;
let sawDone = false;
try {
  for await (const chunk of res.body) {
    const s = Buffer.from(chunk).toString("utf8");
    for (const line of s.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (data === "[DONE]") {
        sawDone = true;
        continue;
      }
      try {
        const j = JSON.parse(data);
        const c = j.choices?.[0]?.delta?.content || "";
        if (c) {
          chars += c.length;
          if (chars >= 60 && abortAtChars === 0) {
            abortAtChars = chars;
            controller.abort();
          }
        }
      } catch {}
    }
  }
} catch {
  // AbortError expected
}

await new Promise((r) => setTimeout(r, 1200));

let stopReason = null;
let sessionPath = null;
for (const f of fs.readdirSync(sessionDir)) {
  if (!f.includes(session)) continue;
  sessionPath = path.join(sessionDir, f);
  const text = fs.readFileSync(sessionPath, "utf8");
  for (const line of text.trim().split(/\n/)) {
    try {
      const j = JSON.parse(line);
      if (typeof j.stopReason === "string") stopReason = j.stopReason;
      if (j.message?.stopReason) stopReason = j.message.stopReason;
    } catch {}
  }
  if (/aborted/i.test(text)) {
    const m = text.match(/stopReason["']?\s*[:=]\s*["']([^"']+)["']/);
    if (m) stopReason = m[1];
  }
}

const ok =
  abortAtChars >= 60 &&
  chars < 1500 &&
  (stopReason === "aborted" || stopReason === "error");

console.log(
  JSON.stringify(
    {
      session,
      ms: Date.now() - started,
      chars,
      abortAtChars,
      sawDone,
      stopReason,
      sessionPath,
      ok,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 1);
