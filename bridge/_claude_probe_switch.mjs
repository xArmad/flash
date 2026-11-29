const session = `picker-${Date.now()}`;

async function chat(model, effort) {
  const response = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": session,
    },
    body: JSON.stringify({
      model,
      reasoning_effort: effort,
      stream: true,
      messages: [{ role: "user", content: "Reply with the single word pong." }],
    }),
  });
  let text = "";
  const raw = await response.text();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const delta = JSON.parse(data).choices?.[0]?.delta || {};
      if (delta.content) text += delta.content;
    } catch {
      // ignore
    }
  }
  return { status: response.status, text: text.slice(0, 80) };
}

const first = await chat("claude-sonnet-5-5[context=200k,reasoning=low]", "low");
const mid = await fetch("http://127.0.0.1:8766/health").then((response) => response.json());
const second = await chat("claude-haiku-5-5[context=1m,reasoning=max]", "max");
const after = await fetch("http://127.0.0.1:8766/health").then((response) => response.json());
const slot = (after.claudeSlots || []).find((item) => item.session === `${session}--anthropic`);
console.log(JSON.stringify({
  session,
  first,
  afterFirst: (mid.claudeSlots || []).find((item) => item.session === `${session}--anthropic`) || null,
  second,
  afterSecond: slot || null,
}, null, 2));
