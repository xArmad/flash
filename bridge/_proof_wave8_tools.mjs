/**
 * Handoff proofs for remaining Wave-5 tools (Delete, TodoWrite, WebFetch, SwitchMode).
 */
async function handoff(label, instruction, nameRe) {
  const session = `${label}-${Date.now()}`;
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
            instruction,
        },
      ],
    }),
  });
  let toolNames = [];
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
          }
        }
        if (j.choices?.[0]?.finish_reason === "tool_calls") break;
      } catch {}
    }
    if (toolNames.length) break;
  }
  const ok = toolNames.some((n) => nameRe.test(n));
  return { label, session, toolNames, ok };
}

const results = [];
results.push(
  await handoff(
    "todowrite",
    "You MUST call TodoWrite exactly once with merge true and one todo id=w8 content=wave8 status=in_progress. No text first.",
    /todowrite/i,
  ),
);
results.push(
  await handoff(
    "webfetch",
    "You MUST call WebFetch exactly once with url https://example.com. No text first. No other tools.",
    /webfetch/i,
  ),
);
results.push(
  await handoff(
    "switchmode",
    "You MUST call SwitchMode exactly once with target_mode_id plan. No text first.",
    /switchmode/i,
  ),
);
results.push(
  await handoff(
    "delete",
    "You MUST call Delete exactly once with path C:\\Users\\armad\\Documents\\reversecursor-playground\\_wave8_delete_me.txt. No text first.",
    /delete/i,
  ),
);

const ok = results.every((r) => r.ok);
console.log(JSON.stringify({ results, ok }, null, 2));
process.exit(ok ? 0 : 2);
