#!/usr/bin/env node
// §63 probe: how many INPUT tokens do preserved prior-turn thinking blocks cost
// on every request? Uses the free /v1/messages/count_tokens endpoint on the
// newest real Pi anthropic session (active chain after last compaction).
//   A = history as sent (thinking blocks with signatures)
//   B = A + context_management clear_thinking keep N turns (server-side)
//   C = thinking blocks removed client-side
// Usage: node _probe_s63_thinking_tokens.mjs [keepTurns=2] [sessionSubstr]
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const KEEP = Number(process.argv[2] || 2);
const auth = JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic || {};
const token = String(auth.access || "");
const BETAS = [
  "claude-code-20250219", "oauth-2025-04-20", "interleaved-thinking-2025-05-14",
  "token-efficient-tools-2025-02-19", "context-management-2025-06-27", "context-1m-2025-08-07",
].join(",");

const sessDir = path.join(here, "pi-sessions");
const files = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic"))
  .map((f) => path.join(sessDir, f)).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
const sessFile = process.argv[3] ? files.find((f) => f.includes(process.argv[3])) : files[0];
const entries = readFileSync(sessFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const byId = new Map(entries.map((e) => [e.id, e]));
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
let start = 0;
chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
const removed = new Set(entries.filter((e) => e.type === "context_edit" && e.replacement == null).map((e) => e.targetId));

const msgs = [];
let pendingTool = [];
const flushTools = () => { if (pendingTool.length) { msgs.push({ role: "user", content: pendingTool }); pendingTool = []; } };
for (const e of chain.slice(start)) {
  if (e.type !== "message" || removed.has(e.id)) continue;
  const m = e.message;
  if (m.role === "toolResult") {
    const text = (m.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || "(empty)";
    pendingTool.push({ type: "tool_result", tool_use_id: m.toolCallId, content: [{ type: "text", text }] });
    continue;
  }
  flushTools();
  if (m.role === "user") {
    const content = Array.isArray(m.content) ? m.content.filter((c) => c.type === "text" && c.text).map((c) => ({ type: "text", text: c.text })) : [{ type: "text", text: String(m.content) }];
    if (content.length) msgs.push({ role: "user", content });
  } else if (m.role === "assistant") {
    const content = [];
    for (const c of m.content || []) {
      if (c.type === "thinking" && (c.thinkingSignature || c.signature)) content.push({ type: "thinking", thinking: c.thinking || "", signature: c.thinkingSignature || c.signature });
      else if (c.type === "redacted_thinking" && c.data) content.push({ type: "redacted_thinking", data: c.data });
      else if (c.type === "text" && c.text) content.push({ type: "text", text: c.text });
      else if (c.type === "toolCall") content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments || {} });
    }
    if (content.length) msgs.push({ role: "assistant", content });
  }
}
flushTools();
// merge consecutive same-role messages
const merged = [];
for (const m of msgs) {
  const last = merged[merged.length - 1];
  if (last && last.role === m.role) last.content = last.content.concat(m.content);
  else merged.push({ role: m.role, content: [...m.content] });
}
while (merged.length && merged[0].role !== "user") merged.shift();
// end on a user message
while (merged.length && merged[merged.length - 1].role !== "user") merged.pop();
// drop dangling tool_use without results (count_tokens validates pairs)
const resultIds = new Set(merged.flatMap((m) => m.content.filter((c) => c.type === "tool_result").map((c) => c.tool_use_id)));
for (const m of merged) if (m.role === "assistant") m.content = m.content.filter((c) => c.type !== "tool_use" || resultIds.has(c.id));
const useIds = new Set(merged.flatMap((m) => m.content.filter((c) => c.type === "tool_use").map((c) => c.id)));
for (const m of merged) if (m.role === "user") m.content = m.content.filter((c) => c.type !== "tool_result" || useIds.has(c.tool_use_id));
const final = merged.filter((m) => m.content.length);

const thinkingBlocks = final.reduce((n, m) => n + m.content.filter((c) => c.type === "thinking").length, 0);
const userTurns = final.filter((m) => m.role === "user" && m.content.some((c) => c.type === "text")).length;
console.log("session", path.basename(sessFile), "messages", final.length, "thinking blocks", thinkingBlocks, "user text turns", userTurns);

const base = {
  model: "claude-opus-5-5",
  system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
  thinking: { type: "adaptive" },
  tools: [...new Set(final.flatMap((m) => m.content.filter((c) => c.type === "tool_use").map((c) => c.name)))].map((name) => ({ name, description: name, input_schema: { type: "object", additionalProperties: true } })),
};
async function count(body) {
  const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": BETAS },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 500) };
}
const A = await count({ ...base, messages: final });
console.log("A as-sent", A.status, JSON.stringify(A.json || A.text));
const B = await count({ ...base, messages: final, context_management: { edits: [{ type: "clear_thinking_20251015", keep: { type: "thinking_turns", value: KEEP } }] } });
console.log(`B clear_thinking keep ${KEEP}`, B.status, JSON.stringify(B.json || B.text));
const stripped = final.map((m) => (m.role === "assistant" ? { ...m, content: m.content.filter((c) => c.type !== "thinking" && c.type !== "redacted_thinking") } : m)).filter((m) => m.content.length);
const C = await count({ ...base, messages: stripped });
console.log("C no thinking", C.status, JSON.stringify(C.json || C.text));
