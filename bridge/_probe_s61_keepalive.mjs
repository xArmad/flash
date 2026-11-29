#!/usr/bin/env node
// §61 live probe: does a `max_tokens: 0` replay of a request body (the cache
// keepalive) work on our OAuth Messages API transport, with the same betas,
// thinking config and effort Pi sends, and does it READ the cache (refresh)
// instead of writing or generating?
//
// Per variant:
//   1. real request, max_tokens 64, 5m marker on the last user block -> expect write
//   2. same body, max_tokens 0, stream false                          -> expect 200,
//      stop_reason max_tokens, content [], cache_read ~= step-1 write, output 0
// Usage: node _probe_s61_keepalive.mjs [model]
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const MODEL = process.argv[2] || "claude-opus-5-5";
const auth = JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic || {};
const token = String(auth.access || "");
if (!token.startsWith("sk-ant-oat")) { console.log("no oat token"); process.exit(2); }

const BETAS = [
  "claude-code-20250219", "oauth-2025-04-20", "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14", "token-efficient-tools-2025-02-19",
  "context-management-2025-06-27", "extended-cache-ttl-2025-04-11", "output-128k-2025-02-19",
  "context-1m-2025-08-07", "compact-2026-09-04",
].join(",");

async function call(body) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json", authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01", "anthropic-beta": BETAS,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 400) };
}

const nonce = randomUUID();
const PAD = `Probe context ${nonce}. This block is stable cacheable context for the keepalive probe. `.repeat(400);
function body(thinking, maxTokens) {
  return {
    model: MODEL,
    max_tokens: maxTokens,
    stream: false,
    system: [
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
      { type: "text", text: PAD, cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    tools: [{ name: "echo", description: "Echo text.", input_schema: { type: "object", properties: { text: { type: "string" } } } }],
    ...(thinking ? { thinking } : {}),
    output_config: { effort: "high" },
    context_management: { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 800000 }, keep: { type: "tool_uses", value: 10 }, clear_at_least: { type: "input_tokens", value: 200000 } }] },
    messages: [
      { role: "user", content: [{ type: "text", text: `Variant ${JSON.stringify(thinking)} ${nonce}. ` + "More history. ".repeat(600) }] },
      { role: "assistant", content: [{ type: "text", text: "Understood." }] },
      { role: "user", content: [{ type: "text", text: "Reply with the single word pong.", cache_control: { type: "ephemeral" } }] },
    ],
  };
}

const variants = [{ type: "adaptive" }, { type: "enabled", budget_tokens: 1024 }, null];
const out = [];
for (const v of variants) {
  const a = await call(body(v, 2048));
  await new Promise((r) => setTimeout(r, 3000));
  const b = await call(body(v, 0));
  const ua = a.json?.usage || {}, ub = b.json?.usage || {};
  out.push({
    thinking: v,
    real: { status: a.status, write: ua.cache_creation_input_tokens, read: ua.cache_read_input_tokens, out: ua.output_tokens, err: a.status !== 200 ? a.text : undefined },
    ping: { status: b.status, stop: b.json?.stop_reason, content: b.json?.content?.length, write: ub.cache_creation_input_tokens, read: ub.cache_read_input_tokens, input: ub.input_tokens, out: ub.output_tokens, err: b.status !== 200 ? b.text : undefined },
  });
}
console.log(JSON.stringify(out, null, 1));
const ok = out.every((o) => o.ping.status === 200 && (o.ping.out || 0) === 0 && (o.ping.read || 0) > 0 && (o.ping.write || 0) < 50);
console.log(ok ? "PROBE OK" : "PROBE FAIL");
process.exitCode = ok ? 0 : 1;
