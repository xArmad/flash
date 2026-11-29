/**
 * Prove Pi→Cursor tool bridges register: prompt forces Grep; expect tool_calls.
 * Does not wait for Cursor execution (handoff only).
 */
const session = `tools-handoff-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "You MUST call the Grep tool exactly once with pattern REVERT-PROOF and path " +
        "C:\\Users\\armad\\Documents\\reversecursor-playground. Do not answer in text first. " +
        "No other tools.",
    },
  ],
};

const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify(body),
});

let raw = "";
let toolNames = [];
let text = "";
let reasoning = 0;
const deadline = Date.now() + 90_000;
for await (const chunk of res.body) {
  if (Date.now() > deadline) break;
  const s = Buffer.from(chunk).toString("utf8");
  raw += s;
  for (const line of s.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      const fr = j.choices?.[0]?.finish_reason;
      if (d.reasoning_content) reasoning += d.reasoning_content.length;
      if (d.content) text += d.content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const name = tc.function?.name || tc.name;
          if (name) toolNames.push(name);
        }
      }
      if (fr === "tool_calls" || fr === "stop") break;
    } catch {}
  }
  if (toolNames.length) break;
}

console.log(
  JSON.stringify(
    {
      session,
      toolNames,
      textChars: text.length,
      reasoningChars: reasoning,
      ok: toolNames.some((n) => /grep/i.test(n)),
      rawTail: raw.slice(-400),
    },
    null,
    2,
  ),
);
process.exit(toolNames.some((n) => /grep/i.test(n)) ? 0 : 1);
