/**
 * Prove Wave-5 bridges hand off: Glob then (separate session) GetMcpTools.
 * Does not wait for Cursor execution.
 */
async function handoff(label, instruction, nameRe) {
  const session = `${label}-${Date.now()}`;
  const body = {
    model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
    reasoning_effort: "off",
    stream: true,
    messages: [
      {
        role: "user",
        content:
          "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
          instruction,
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
            const name = tc.function?.name || tc.name;
            if (name) toolNames.push(name);
          }
        }
        const fr = j.choices?.[0]?.finish_reason;
        if (fr === "tool_calls" || fr === "stop") break;
      } catch {}
    }
    if (toolNames.length) break;
  }
  const ok = toolNames.some((n) => nameRe.test(n));
  return { label, session, toolNames, ok };
}

const glob = await handoff(
  "glob",
  "You MUST call the Glob tool exactly once with glob_pattern *.txt under the workspace. No text first. No other tools.",
  /glob/i,
);
const mcp = await handoff(
  "getmcp",
  "You MUST call GetMcpTools exactly once with server studio-mirror. No text first. No other tools.",
  /getmcptools/i,
);

const ok = glob.ok && mcp.ok;
console.log(JSON.stringify({ glob, mcp, ok }, null, 2));
process.exit(ok ? 0 : 2);
