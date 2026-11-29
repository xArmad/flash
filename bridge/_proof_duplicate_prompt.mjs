/**
 * Same user text while a Cursor tool call is still outstanding must re-emit
 * that call. After the turn finishes, the same text must run again.
 */
const session = `dup-${Date.now()}`;
const headers = {
  authorization: "Bearer pi-slot-local",
  "content-type": "application/json",
  "x-reversecursor-session": session,
};
const user = {
  role: "user",
  content:
    "You are now in Agent mode.\n\n" +
    "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
    "You MUST call the read tool exactly once. file_path is " +
    "C:/Users/armad/Documents/reversecursor-playground/_dup_probe.txt. " +
    "No text first. After the tool result, reply with the single word DONE and call no other tool.",
};

async function post(messages, budgetMs = 120_000) {
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
      reasoning_effort: "off",
      stream: true,
      messages,
    }),
  });
  let buf = "";
  let text = "";
  const tools = new Map();
  const deadline = Date.now() + budgetMs;
  for await (const chunk of res.body) {
    if (Date.now() > deadline) break;
    buf += Buffer.from(chunk).toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        const d = j.choices?.[0]?.delta || {};
        if (d.content) text += d.content;
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const index = tc.index ?? 0;
            const cur = tools.get(index) || { id: "", name: "", arguments: "" };
            if (tc.id) cur.id = tc.id;
            const name = tc.function?.name || tc.name;
            if (name) cur.name = name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
            tools.set(index, cur);
          }
        }
      } catch {}
    }
  }
  return { status: res.status, text, tools: [...tools.values()] };
}

const first = await post([user]);
const call = first.tools.find((tool) => tool.id) || { id: "", name: "" };
const again = await post([user], 30_000);
const reattached = again.tools.some((tool) => tool.id && tool.id === call.id);
let pendingId = call.id;
let finished = { status: 0, text: "", tools: [] };
for (let round = 0; round < 3 && pendingId; round++) {
  finished = await post(
    [{ role: "tool", tool_call_id: pendingId, content: "probe line\n" }],
    120_000,
  );
  pendingId = finished.tools.find((tool) => tool.id)?.id || "";
  if (finished.text.trim()) break;
}
const retry = await post([user]);
const retryRan = retry.text.trim().length > 0 || retry.tools.some((tool) => tool.id);
const ok = Boolean(call.id) && reattached && finished.status === 200 && !pendingId && retryRan;

console.log(
  JSON.stringify(
    {
      session,
      first: { id: call.id, name: call.name, tools: first.tools.length },
      reattachIds: again.tools.map((tool) => tool.id),
      reattached,
      finished: { status: finished.status, text: finished.text.trim().slice(0, 80), tools: finished.tools.map((t) => t.name) },
      retry: { text: retry.text.trim().slice(0, 80), tools: retry.tools.map((t) => ({ id: t.id, name: t.name })) },
      ok,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
