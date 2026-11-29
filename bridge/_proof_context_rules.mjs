/**
 * Rules live in an earlier user message (request-context), not the last turn.
 * The reply must start with PINEAPPLE, and the final chunk must carry usage.
 */
const session = `ctx-rules-${Date.now()}`;

const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "<user_rule>\nAlways answer with the word PINEAPPLE first\n</user_rule>\n\n" +
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n",
    },
    {
      role: "user",
      content: "<timestamp>Friday, Oct 23, 2026, 5:21 PM</timestamp>\n<user_query>\nsay hi\n</user_query>",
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

let text = "";
let promptTokens = 0;
let sawUsage = false;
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
      if (j.usage && Number(j.usage.prompt_tokens) > 0) {
        sawUsage = true;
        promptTokens = Number(j.usage.prompt_tokens);
      }
    } catch {
      // ignore partial SSE lines
    }
  }
}

const reply = text.trim();
const pineapple = reply.startsWith("PINEAPPLE");
const ok = res.status === 200 && pineapple && sawUsage && promptTokens > 0;
console.log(
  JSON.stringify(
    {
      session,
      status: res.status,
      pineapple,
      sawUsage,
      promptTokens,
      reply: reply.slice(0, 120),
      ok,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
