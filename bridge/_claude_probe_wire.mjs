const cases = [
  { model: "claude-sonnet-5-5", effort: "low" },
  { model: "claude-sonnet-5-5", effort: "max" },
];

async function one(item) {
  const response = await fetch("http://127.0.0.1:8771/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: item.model,
      max_tokens: 64,
      output_config: { effort: item.effort },
      messages: [{ role: "user", content: "Reply with the single word pong." }],
    }),
  });
  const raw = await response.text();
  let wireModel = "";
  let thinking = 0;
  let text = "";
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("event:")) events.push(line.slice(6).trim());
    if (!line.startsWith("data:")) continue;
    try {
      const data = JSON.parse(line.slice(5).trim());
      if (data.type === "message_start" && data.message?.model) wireModel = data.message.model;
      if (data.type === "content_block_start" && data.content_block?.type === "thinking") thinking += 1;
      if (data.type === "content_block_delta" && data.delta?.type === "thinking_delta") {
        thinking += String(data.delta.thinking || "").length;
      }
      if (data.delta?.type === "text_delta") text += data.delta.text || "";
    } catch {
      // non-json
    }
  }
  return {
    status: response.status,
    asked: item.model,
    effort: item.effort,
    wireModel,
    thinking,
    text: text.slice(0, 40),
    events: [...new Set(events)],
    bytes: raw.length,
  };
}

for (const item of cases) {
  console.log(JSON.stringify(await one(item)));
}
