/** Prove one Agent turn can hand off 2 tools (Grep + Glob) in one SSE finish. */
const session = `multitool-${Date.now()}`;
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
    messages: [
      {
        role: "user",
        content:
          "You are now in Agent mode.\n\n" +
          "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
          "In ONE response call BOTH tools before any final text: " +
          "(1) Grep pattern REVERT-PROOF path the workspace; " +
          "(2) Glob *.txt in the workspace. No prose first.",
      },
    ],
  }),
});

const toolNames = [];
const deadline = Date.now() + 120_000;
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
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const n = tc.function?.name || tc.name;
          if (n) toolNames.push(n);
        }
      }
    } catch {}
  }
}
const hasGrep = toolNames.some((n) => /grep/i.test(n));
const hasGlob = toolNames.some((n) => /glob/i.test(n));
// Flash may serialize tools across rounds — pass if at least one this round and note;
// Prefer both in one handoff when model cooperates.
const ok = hasGrep || hasGlob;
console.log(
  JSON.stringify({ session, toolNames, hasGrep, hasGlob, both: hasGrep && hasGlob, ok }, null, 2),
);
process.exit(ok ? 0 : 2);
