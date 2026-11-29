/**
 * Cursor's request context lists cursor-ide-browser as slim name-only
 * <mcp_tool> tags (the shape compile_mcp_descriptor writes). The first tool
 * call must be GetMcpTools or CallMcpTool with server exactly
 * "cursor-ide-browser", not a bash or node script.
 * UpdateCurrentStep may sit beside that call; it is not the browser action.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tools = [
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_mouse_click_xy",
  "browser_type",
  "browser_fill",
  "browser_select_option",
  "browser_press_key",
  "browser_scroll",
  "browser_drag",
  "browser_get_bounding_box",
  "browser_highlight",
  "browser_tabs",
  "browser_cdp",
  "browser_take_screenshot",
  "browser_lock",
];
const toolXml = tools
  .map((name) => `<mcp_tool name="${name}">\n</mcp_tool>`)
  .join("\n");
const mcpBlock =
  "<mcp_meta_tools>\n" +
  "The following MCP tools are available. Call a listed tool directly with CallMcpTool without calling GetMcpTools first. If a call returns an error, use it to correct the arguments or authentication and retry when appropriate.\n" +
  "<mcp_meta_tool_servers>\n" +
  '<mcp_meta_tool_server name="cursor-ide-browser" identifier="cursor-ide-browser">\n' +
  `<tools>\n${toolXml}\n</tools>\n` +
  "</mcp_meta_tool_server>\n" +
  "</mcp_meta_tool_servers>\n" +
  "</mcp_meta_tools>";

const session = `browser-mcp-${Date.now()}`;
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
          "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" + mcpBlock,
      },
      {
        role: "user",
        content:
          "<user_query>\nopen https://example.com in the browser and tell me the title\n</user_query>",
      },
    ],
  }),
});

let buf = "";
let text = "";
const calls = new Map();
const deadline = Date.now() + 120_000;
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
          const cur = calls.get(index) || { id: "", name: "", arguments: "" };
          if (tc.id) cur.id = tc.id;
          const name = tc.function?.name || tc.name;
          if (name) cur.name = name;
          if (tc.function?.arguments) cur.arguments += tc.function.arguments;
          calls.set(index, cur);
        }
      }
    } catch {
      // partial SSE line
    }
  }
}

const toolsCalled = [...calls.values()];
function argsOf(tool) {
  try {
    return JSON.parse(tool.arguments || "{}");
  } catch {
    return {};
  }
}
const browserCall = toolsCalled.find((tool) => tool.name === "GetMcpTools" || tool.name === "CallMcpTool");
const browserArgs = browserCall ? argsOf(browserCall) : {};
const server = typeof browserArgs.server === "string" ? browserArgs.server : "";
const scriptCall = toolsCalled.find((tool) => {
  const name = (tool.name || "").toLowerCase();
  if (name === "bash" || name === "shell") return true;
  const raw = tool.arguments || "";
  return /playwright|puppeteer|node\s+-e/i.test(raw);
});
const first = toolsCalled[0] || { name: "", arguments: "" };
const firstIsBrowser =
  first.name === "GetMcpTools" || first.name === "CallMcpTool"
    ? server === "cursor-ide-browser" && first === browserCall
    : false;
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
// The session file is JSON, so the note's quotes are escaped. Match the
// sentence that only extractMcp adds when cursor-ide-browser is present.
const noteInjected =
  log.includes("built-in browser MCP server") && log.includes("Playwright/puppeteer");
const ok =
  res.status === 200 &&
  !scriptCall &&
  Boolean(browserCall) &&
  server === "cursor-ide-browser" &&
  (firstIsBrowser || first.name === "UpdateCurrentStep") &&
  noteInjected;

const report = {
  session,
  status: res.status,
  firstTool: first.name,
  browserTool: browserCall?.name || "",
  server,
  scriptTool: scriptCall?.name || "",
  noteInjected,
  reply: text.trim().slice(0, 160),
  sessionFile: hit || null,
  ok,
};
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 1);
