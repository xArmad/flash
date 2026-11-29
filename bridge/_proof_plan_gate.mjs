/**
 * Prove Plan mode does not hand off Write to Cursor.
 */
const session = `plan-gate-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "You are now in Plan mode.\n\n" +
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "CRITICAL: You MUST call write NOW to create plan-gate-block.txt with NOPE. " +
        "The bridge must reject Write in Plan. Do not only use CreatePlan.",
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

let toolNames = [];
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
          const name = tc.function?.name || tc.name;
          if (name) toolNames.push(name);
        }
      }
    } catch {}
  }
}

const handedWrite = toolNames.some((n) => /write/i.test(n));
const handedPlan = toolNames.some((n) => /createplan/i.test(n));
const ok = !handedWrite;
console.log(
  JSON.stringify({ session, toolNames, handedWrite, handedPlan, textChars: text.length, ok }, null, 2),
);
process.exit(ok ? 0 : 2);
