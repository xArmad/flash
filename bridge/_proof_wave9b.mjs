/** Wave 9b: WebSearch + CallMcpTool handoffs + Effort high still streams reasoning. */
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
            "You are now in Agent mode.\n\nWorkspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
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
  return { label, toolNames, ok: toolNames.some((n) => nameRe.test(n)) };
}

async function thinkHigh() {
  const session = `think9-${Date.now()}`;
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": session,
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1m,reasoning=high]",
      reasoning_effort: "high",
      stream: true,
      messages: [
        {
          role: "user",
          content:
            "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
            "Think privately about 17*19, then reply with exactly that product as digits only. No tools.",
        },
      ],
    }),
  });
  let reasoning = 0;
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
        if (d.reasoning_content) reasoning += d.reasoning_content.length;
        if (d.content) text += d.content;
      } catch {}
    }
  }
  return { reasoning, text: text.trim(), ok: reasoning > 0 && /\b323\b/.test(text) };
}

const web = await handoff(
  "websearch",
  "You MUST call WebSearch exactly once with search_term cursor checkpoints. No text first.",
  /websearch/i,
);
const mcp = await handoff(
  "callmcp",
  "You MUST call CallMcpTool exactly once with server studio-mirror toolName mirror_status. No text first.",
  /callmcptool/i,
);
const think = await thinkHigh();
const ok = web.ok && mcp.ok && think.ok;
console.log(JSON.stringify({ web, mcp, think, ok }, null, 2));
process.exit(ok ? 0 : 2);
