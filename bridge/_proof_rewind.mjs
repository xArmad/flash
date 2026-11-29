/**
 * Prove /__bridge__/rewind newSession + user-turn-count rewind detect path exists.
 */
const session = `rewind-live-${Date.now()}`;
const cwd = "C:\\Users\\armad\\Documents\\reversecursor-playground";

const r1 = await fetch("http://127.0.0.1:8766/__bridge__/rewind", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ session, cwd }),
});
const j1 = await r1.json();

// Seed one user turn
const turn = async (n, users) => {
  const messages = [];
  for (let i = 0; i < users; i++) {
    messages.push({
      role: "user",
      content: `Workspace Path: ${cwd}\n\nSay only: ping${i + 1}`,
    });
  }
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": session,
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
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
        if (j.choices?.[0]?.delta?.content) text += j.choices[0].delta.content;
      } catch {}
    }
  }
  return text;
};

const t1 = await turn(1, 1);
const t2 = await turn(2, 2);
// Rewind: fewer user messages than before
const t3 = await turn(3, 1);

console.log(
  JSON.stringify(
    {
      rewindApi: j1,
      t1: t1.trim().slice(0, 40),
      t2: t2.trim().slice(0, 40),
      t3: t3.trim().slice(0, 40),
      ok: Boolean(j1.ok) && t3.length > 0,
    },
    null,
    2,
  ),
);
process.exit(j1.ok && t3.length > 0 ? 0 : 1);
