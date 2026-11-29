const response = await fetch("http://127.0.0.1:8771/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "claude-haiku-5-5",
    max_tokens: 32,
    messages: [{ role: "user", content: "Reply with the single word pong." }],
  }),
});
console.log(response.status);
console.log(await response.text());
