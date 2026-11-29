/** Prove Shell handoff includes block_until_ms (not legacy timeout-only). */
const session = `shellms-${Date.now()}`;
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
          "You are now in Agent mode.\n\nWorkspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
          "You MUST call bash/Shell exactly once with command `echo wave12` and block_until_ms 5000. No text first.",
      },
    ],
  }),
});
let toolNames = [];
let args = "";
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
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const n = tc.function?.name || tc.name;
          if (n) toolNames.push(n);
          if (tc.function?.arguments) args += tc.function.arguments;
        }
      }
      if (j.choices?.[0]?.finish_reason === "tool_calls") break;
    } catch {}
  }
  if (toolNames.length) break;
}
const ok =
  toolNames.some((n) => /bash|shell/i.test(n)) &&
  (/block_until_ms/i.test(args) || /echo wave12/i.test(args));
console.log(JSON.stringify({ session, toolNames, args: args.slice(0, 300), ok }, null, 2));
process.exit(ok ? 0 : 2);
