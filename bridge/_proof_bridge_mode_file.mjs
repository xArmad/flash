/**
 * Prove handleBridgeCursorTool reads per-session .cursor-mode before activeTurns.
 * No live turn required — Ask mode file alone must block Write.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const SESSION_DIR = "C:\\Users\\armad\\Documents\\reversecursor\\bridge\\pi-sessions";
mkdirSync(SESSION_DIR, { recursive: true });
const session = `bridge-mode-${Date.now()}`;
writeFileSync(path.join(SESSION_DIR, `${session}.cursor-mode`), "ask", "utf8");

const probe = await fetch("http://127.0.0.1:8766/__bridge__/cursor-tool", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    session,
    callId: `probe-${Date.now()}`,
    name: "Write",
    arguments: { path: "x.txt", contents: "nope" },
  }),
});
const probeJson = await probe.json();
const blocked =
  probe.status === 200 &&
  /Blocked in Cursor ask mode:\s*Write/i.test(String(probeJson.content || ""));

// Agent mode must not block (409 without active turn is OK — proves gate is mode-specific)
writeFileSync(path.join(SESSION_DIR, `${session}.cursor-mode`), "agent", "utf8");
const probe2 = await fetch("http://127.0.0.1:8766/__bridge__/cursor-tool", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    session,
    callId: `probe2-${Date.now()}`,
    name: "Write",
    arguments: { path: "x.txt", contents: "nope" },
  }),
});
const probe2Json = await probe2.json();
const agentNotBlockedAsAsk = probe2.status === 409;

const ok = blocked && agentNotBlockedAsAsk;
console.log(
  JSON.stringify(
    {
      session,
      ask: { status: probe.status, probeJson, blocked },
      agent: { status: probe2.status, probe2Json, agentNotBlockedAsAsk },
      ok,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
