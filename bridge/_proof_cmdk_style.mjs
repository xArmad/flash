/**
 * Prove Cmd-K shaped prompt is answered by Pi Flash (same content shape as
 * cmdk.rs format_user_content → generate_text). Full Connect protobuf UI path
 * is covered by vendor binary containing StreamCmdK + supports_cmd_k.
 */
const session = `cmdk-style-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "system",
      content: "You are Cursor Cmd-K on Pi Flash. Be concise.",
    },
    {
      role: "user",
      content:
        "Cmd-K request:\nrename foo to bar\n\n" +
        "File: C:\\\\Users\\\\armad\\\\Documents\\\\reversecursor-playground\\\\cmdk-demo.ts\n\n" +
        "Selected lines starting at 1:\n```\nconst foo = 1;\n```\n\n" +
        "Reply with the edited code only when replacing a selection; otherwise answer briefly.\n" +
        "Return only: const bar = 1;",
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
for await (const chunk of res.body) {
  const s = Buffer.from(chunk).toString("utf8");
  for (const line of s.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      if (d.content) text += d.content;
    } catch {}
  }
}

const ok = /const\s+bar\s*=\s*1/.test(text);
console.log(JSON.stringify({ session, text: text.trim(), ok }, null, 2));
process.exit(ok ? 0 : 2);
