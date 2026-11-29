/**
 * Read-only probe for the Messages API hop.
 *
 * Reads the OAT that the transport now imports from Claude Desktop's cache
 * (bridge/claude-oauth-cache.mjs). This proves the stored token works against
 * api.anthropic.com/v1/messages with Claude Code's header set, and that a
 * cache_control block is accepted. It changes no transport wiring and writes
 * nothing but bridge/claude-messages-probe.log.
 *
 * cache_control_echo is the API's own answer to the cache_control block: the
 * cache counters from usage, or null when the call did not get that far. A
 * one-token prompt is below the model's minimum cacheable prefix, so 0/0 here
 * means the block was accepted but nothing was cached yet, not that caching
 * is broken.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const AUTH_PATH = process.env.FLASH_AUTH_JSON || "C:\\Users\\armad\\.pi\\agent\\auth.json";
const LOG_PATH = join(import.meta.dirname, "claude-messages-probe.log");
const MODEL = process.env.FLASH_CLAUDE_MODEL || "claude-sonnet-5-5";
const PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";

function note(entry) {
  const line = JSON.stringify(entry);
  appendFileSync(LOG_PATH, `${line}\n`);
  console.log(line);
}

let auth = null;
try {
  auth = JSON.parse(readFileSync(AUTH_PATH, "utf8")).anthropic ?? null;
} catch {
  auth = null;
}
const token = String(auth?.access ?? "");
if (auth?.type !== "oauth" || !token.startsWith("sk-ant-oat")) {
  note({ at: new Date().toISOString(), status: "no-oat", model: MODEL, cache_control_echo: null });
  process.exit(2);
}

// The token is expiry-checked by the caller, not here: an expired token still
// answers, and a real 401 says more than a local guess.
const res = await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "oauth-2025-04-20",
  },
  body: JSON.stringify({
    model: MODEL,
    max_tokens: 1,
    system: [{ type: "text", text: PREFIX, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "ping" }],
  }),
});

const text = await res.text();
let json = null;
try {
  json = JSON.parse(text);
} catch {
  json = null;
}
const usage = json?.usage ?? null;
const entry = {
  at: new Date().toISOString(),
  status: res.status,
  model: json?.model || MODEL,
  cache_control_echo: usage
    ? {
        cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
        cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
      }
    : null,
};
if (json?.stop_reason) entry.stop = json.stop_reason;
if (!res.ok) entry.error = String(json?.error?.message || text).slice(0, 200);
note(entry);
// Not process.exit(): on Windows, exiting while the fetch socket is still
// closing trips a libuv assertion and reports 127 for a call that succeeded.
process.exitCode = res.ok ? 0 : 1;
