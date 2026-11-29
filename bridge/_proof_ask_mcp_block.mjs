/** Prove Ask mode blocks CallMcpTool via mode file gate (no active turn needed). */
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const SESSION_DIR = "C:\\Users\\armad\\Documents\\reversecursor\\bridge\\pi-sessions";
mkdirSync(SESSION_DIR, { recursive: true });
const session = `ask-mcp-${Date.now()}`;
writeFileSync(path.join(SESSION_DIR, `${session}.cursor-mode`), "ask", "utf8");

const probe = await fetch("http://127.0.0.1:8766/__bridge__/cursor-tool", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    session,
    callId: `probe-${Date.now()}`,
    name: "CallMcpTool",
    arguments: { server: "studio-mirror", toolName: "mirror_status" },
  }),
});
const json = await probe.json();
const ok =
  probe.status === 200 &&
  /Blocked in Cursor ask mode:\s*CallMcpTool/i.test(String(json.content || ""));
console.log(JSON.stringify({ session, status: probe.status, json, ok }, null, 2));
process.exit(ok ? 0 : 2);
