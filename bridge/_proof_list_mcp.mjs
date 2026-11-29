/**
 * Prove ListMcpResources bridge registers and hands off.
 */
const session = `listmcp-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "You MUST call the ListMcpResources tool exactly once with server studio-mirror. " +
        "Do not answer in text first. No other tools.",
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
let raw = "";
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
      if (d.content) text += d.content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const name = tc.function?.name || tc.name;
          if (name) toolNames.push(name);
        }
      }
      const fr = j.choices?.[0]?.finish_reason;
      if (fr === "tool_calls" || fr === "stop") break;
    } catch {}
  }
  if (toolNames.length) break;
}

const ok = toolNames.some((n) => /listmcpresources/i.test(n));
console.log(
  JSON.stringify(
    { session, toolNames, textChars: text.length, ok, rawTail: raw.slice(-500) },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
