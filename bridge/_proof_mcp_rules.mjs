/**
 * Prove compact MCP + rules injection appears in Pi prompt path (via health/log side).
 * Sends a system+user blob with fake mcp_meta and user_rule; asks model to echo
 * the first MCP server name from context — proves injection without fat prefix.
 */
const session = `mcp-rules-${Date.now()}`;
const body = {
  model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
  reasoning_effort: "off",
  stream: true,
  messages: [
    {
      role: "system",
      content:
        "<rules>\n<user_rule>\nAlways prefer playground paths.\n</user_rule>\n</rules>\n\n" +
        "<mcp_meta_tools>\n<mcp_meta_tool_servers>\n" +
        '<mcp_meta_tool_server name="studio-mirror" identifier="studio-mirror">' +
        "<tools><mcp_tool name=\"mirror_status\"></mcp_tool></tools>" +
        "</mcp_meta_tool_server>\n</mcp_meta_tool_servers>\n</mcp_meta_tools>",
    },
    {
      role: "user",
      content:
        "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
        "Reply with exactly two tokens separated by a space: the MCP server name from " +
        "context and the word RULES_OK if you saw a compact rules note. No tools.",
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

const ok =
  /studio-mirror/i.test(text) && (/RULES_OK/i.test(text) || /playground/i.test(text));
console.log(JSON.stringify({ session, text: text.trim(), ok }, null, 2));
process.exit(ok ? 0 : 2);
