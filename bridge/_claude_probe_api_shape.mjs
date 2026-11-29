/**
 * Shape checks for the Messages API hop, before any transport change:
 *   1. does the oat token work with no system prompt at all
 *   2. does it work with Claude Code's identity line as the first system block
 *   3. does the API reject Pi's output_config extension
 *   4. does a tools array plus cache_control survive
 * Read-only: one token per call, nothing written.
 */
import { readFileSync } from "node:fs";

const auth = JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic;
const headers = {
  "content-type": "application/json",
  authorization: `Bearer ${auth.access}`,
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "oauth-2025-04-20",
};
const prefix = [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }];
const base = { model: "claude-sonnet-5-5", max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
const cases = [
  ["no-system", { ...base }],
  ["code-prefix", { ...base, system: prefix }],
  ["output-config", { ...base, system: prefix, output_config: { effort: "high" } }],
  ["tools-cache", {
    ...base,
    system: [{ type: "text", text: prefix[0].text, cache_control: { type: "ephemeral" } }],
    tools: [{ name: "ping", description: "Return pong.", input_schema: { type: "object", properties: {} }, cache_control: { type: "ephemeral" } }],
  }],
];

for (const [name, body] of cases) {
  const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  console.log(JSON.stringify({
    name,
    status: res.status,
    error: res.ok ? null : String(json?.error?.message || "").slice(0, 160),
    usage: json?.usage ? { in: json.usage.input_tokens, cacheWrite: json.usage.cache_creation_input_tokens, cacheRead: json.usage.cache_read_input_tokens } : null,
  }));
}
