/**
 * Prove detectMode uses last user turn (not sticky earlier Ask in history).
 */
async function turn(session, messages) {
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": session,
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
      reasoning_effort: "off",
      stream: true,
      messages,
    }),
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
  return text;
}

const session = `mode-detect-${Date.now()}`;
// History contains Ask, but latest user is Agent — model must answer AGENT_MODE
// (slot should apply Agent modeNote, not Ask blocks).
const text = await turn(session, [
  {
    role: "user",
    content: "You are now in Ask mode.\n\nOld ask turn. Ignore.",
  },
  {
    role: "assistant",
    content: "ok",
  },
  {
    role: "user",
    content:
      "You are now in Agent mode.\n\n" +
      "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
      "Reply with exactly AGENT_MODE. No tools.",
  },
]);

const ok = /AGENT_MODE/i.test(text);
console.log(JSON.stringify({ session, text: text.trim(), ok }, null, 2));
process.exit(ok ? 0 : 2);
