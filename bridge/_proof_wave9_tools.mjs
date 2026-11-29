/**
 * Wave 9 handoffs: ReadLints, CreatePlan, AskQuestion, FetchMcpResource, EditNotebook.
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
    "readlints",
    "You MUST call ReadLints exactly once with paths [C:\\\\Users\\\\armad\\\\Documents\\\\reversecursor-playground]. No text first.",
    /readlints/i,
  ),
);
results.push(
  await handoff(
    "createplan",
    "You MUST call CreatePlan exactly once with plan 'wave9 proof plan' and name wave9. No text first.",
    /createplan/i,
  ),
);
results.push(
  await handoff(
    "askq",
    "You MUST call AskQuestion exactly once with title wave9 and one question. No text first.",
    /askquestion/i,
  ),
);
results.push(
  await handoff(
    "fetchmcp",
    "You MUST call FetchMcpResource exactly once with server studio-mirror and uri resource://wave9. No text first.",
    /fetchmcpresource/i,
  ),
);
results.push(
  await handoff(
    "editnb",
    "You MUST call EditNotebook exactly once with target_notebook C:\\\\Users\\\\armad\\\\Documents\\\\reversecursor-playground\\\\x.ipynb cell_idx 0 is_new_cell true cell_language python old_string '' new_string print(1). No text first.",
    /editnotebook/i,
  ),
);

const ok = results.every((r) => r.ok);
console.log(JSON.stringify({ results, ok }, null, 2));
process.exit(ok ? 0 : 2);
