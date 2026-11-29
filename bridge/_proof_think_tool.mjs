/**
 * Prove thinking_delta + tool handoff in one turn (Effort high, force Grep).
 */
const session = `think-tool-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=high]",
  reasoning_effort: "high",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "Think privately about which tool to use, then call Grep with pattern REVERT-PROOF " +
        "and path C:\\Users\\armad\\Documents\\reversecursor-playground. No final answer text.",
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

let reasoning = 0;
let toolNames = [];
const deadline = Date.now() + 120_000;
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
      if (d.reasoning_content) reasoning += d.reasoning_content.length;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const name = tc.function?.name || tc.name;
          if (name) toolNames.push(name);
        }
      }
    } catch {}
  }
  if (toolNames.length && reasoning > 0) break;
}

const ok = reasoning > 0 && toolNames.some((n) => /grep/i.test(n));
console.log(JSON.stringify({ session, reasoningChars: reasoning, toolNames, ok }, null, 2));
process.exit(ok ? 0 : 1);
