/**
 * §25 live probe: send the full nine-beta header set in one minimal request
 * and confirm the server returns 200 with usage. One-token response, so the
 * five-hour cap takes a trivial hit. Writes nothing persistent.
 */
import { readFileSync } from "node:fs";

const AUTH = "C:\\Users\\armad\\.pi\\agent\\auth.json";
const token = JSON.parse(readFileSync(AUTH, "utf8")).anthropic?.access || "";
if (!token.startsWith("sk-ant-oat")) {
  console.error("no oat token in auth.json");
  process.exit(2);
}

const beta = [
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "context-management-2025-06-27",
  "extended-cache-ttl-2025-04-11",
  "output-128k-2025-02-19",
  "context-1m-2025-08-07",
  "compact-2026-09-04",
].join(",");

const res = await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": beta,
  },
  body: JSON.stringify({
    model: "claude-sonnet-5-5",
    max_tokens: 1,
    system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
    messages: [{ role: "user", content: "." }],
    metadata: { user_id: "cc-proof-live-nine-betas" },
  }),
});
const txt = await res.text();
console.log("status", res.status);
if (!res.ok) {
  console.log("error", txt.slice(0, 240));
  process.exit(1);
}
const json = JSON.parse(txt);
console.log("usage", JSON.stringify(json.usage));
console.log("stop_reason", json.stop_reason);
