const thinking = process.argv[2] || "high";
const session = process.argv[3] || `wave1-${thinking}`;
const body = {
  model: `deepseek-v4.1-flash[context=1m,reasoning=${thinking}]`,
  reasoning_effort: thinking,
  stream: true,
  messages: [
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "What is 17*19? Do the multiplication step by step in your private thinking. " +
        "Final answer: one number only.",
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
let reasoning = 0;
let text = "";
for await (const chunk of res.body) {
  const s = Buffer.from(chunk).toString("utf8");
  raw += s;
  for (const line of s.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      if (d.reasoning_content) {
        reasoning += d.reasoning_content.length;
        process.stdout.write(`[think]${d.reasoning_content}`);
      }
      if (d.content) {
        text += d.content;
        process.stdout.write(`[text]${d.content}`);
      }
    } catch {}
  }
}
process.stdout.write(
  `\n--- summary thinking=${thinking} reasoningChars=${reasoning} text=${JSON.stringify(text)} bytes=${raw.length}\n`,
);
