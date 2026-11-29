#!/usr/bin/env node
// §64 measurement (free: count_tokens does not consume quota): how many
// INPUT tokens does the live Claude history cost per request, and how much of
// that is old thinking / tool results / tool inputs / user text?
// Rebuilds the history from the newest anthropic Pi session, applies §62
// dedupe + §63 elision (what is actually sent), then counts variants.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dedupeContext } from "./context-dedupe.mjs";
import { elideStale } from "./stale-elide.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const auth = JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic || {};
const token = String(auth.access || "");
const MODEL = process.argv[2] || "claude-opus-5-5";
const dir = path.join(here, "pi-sessions");
const file = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic")).map((f) => path.join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const entries = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const byId = new Map(entries.map((e) => [e.id, e]));
const removed = new Set(entries.filter((e) => e.type === "context_edit" && e.replacement == null).map((e) => e.targetId));
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
let start = 0;
chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
const raw = [];
for (const e of chain.slice(start)) {
  if (e.type !== "message" || removed.has(e.id)) continue;
  const m = e.message;
  if (m.role === "toolResult") {
    const content = (m.content || []).filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text || "" }));
    const block = { type: "tool_result", tool_use_id: m.toolCallId, content: content.length ? content : [{ type: "text", text: "(no output)" }] };
    const last = raw[raw.length - 1];
    if (last && last.role === "user" && last.content.every((c) => c.type === "tool_result")) last.content.push(block);
    else raw.push({ role: "user", content: [block] });
  } else if (m.role === "user") {
    const content = Array.isArray(m.content) ? m.content.filter((c) => c.type === "text" && c.text).map((c) => ({ type: "text", text: c.text })) : [{ type: "text", text: String(m.content) }];
    raw.push({ role: "user", content: content.length ? content : [{ type: "text", text: "." }] });
  } else if (m.role === "assistant") {
    const content = [];
    for (const c of m.content || []) {
      if (c.type === "thinking" && (c.thinkingSignature || c.signature)) content.push({ type: "thinking", thinking: c.thinking || "", signature: c.thinkingSignature || c.signature });
      else if (c.type === "text" && c.text) content.push({ type: "text", text: c.text });
      else if (c.type === "toolCall") content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments || {} });
    }
    if (content.length) raw.push({ role: "assistant", content });
  }
}
// merge consecutive same-role messages (API requires alternation)
const hist = [];
for (const m of raw) {
  const last = hist[hist.length - 1];
  if (last && last.role === m.role) last.content.push(...m.content);
  else hist.push({ role: m.role, content: [...m.content] });
}
while (hist.length && hist[hist.length - 1].role !== "user") hist.pop();
// Pair repair: keep a tool_use only if the next message answers it, and a
// tool_result only if the previous message asked for it (interrupted tool
// calls and context edits leave orphans in the session file).
for (let i = 0; i < hist.length; i += 1) {
  const m = hist[i];
  if (m.role === "assistant") {
    const answered = new Set((hist[i + 1]?.content || []).filter((c) => c.type === "tool_result").map((c) => c.tool_use_id));
    m.content = m.content.filter((c) => c.type !== "tool_use" || answered.has(c.id));
  } else {
    const asked = new Set((hist[i - 1]?.content || []).filter((c) => c.type === "tool_use").map((c) => c.id));
    m.content = m.content.filter((c) => c.type !== "tool_result" || asked.has(c.tool_use_id));
  }
  if (!m.content.length) m.content = [{ type: "text", text: "." }];
}
const sent = elideStale(dedupeContext(hist).messages);
console.log(`messages=${sent.messages.length} boundary=${sent.boundary}`);

async function count(messages, label) {
  const res = await fetch("https://api.anthropic.com/v1/messages/count_tokens", {
    method: "POST",
    headers: {
      "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-1m-2025-08-07",
    },
    body: JSON.stringify({ model: MODEL, system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }], thinking: { type: "enabled", budget_tokens: 4000 }, messages }),
  });
  const j = await res.json().catch(() => ({}));
  console.log(`${label.padEnd(34)} status=${res.status} tokens=${j.input_tokens ?? JSON.stringify(j).slice(0, 200)}`);
  return j.input_tokens || 0;
}
const strip = (pred) => sent.messages.map((m) => {
  const content = m.content.filter((c) => !pred(c, m));
  return { ...m, content: content.length ? content : [{ type: "text", text: "." }] };
});
const full = await count(sent.messages, "sent (dedupe+elide)");
const noThink = await count(strip((c) => c.type === "thinking"), "minus all thinking");
const tr = (fn) => sent.messages.map((m) => ({ ...m, content: m.content.map((c) => (c.type === "tool_result" ? { ...c, content: [{ type: "text", text: "." }] } : fn ? fn(c) : c)) }));
const noResults = await count(tr(), "minus tool_result text");
const noInputs = await count(sent.messages.map((m) => ({ ...m, content: m.content.map((c) => (c.type === "tool_use" ? { ...c, input: {} } : c)) })), "minus tool_use inputs");
const raw0 = await count(hist, "raw (no dedupe/elide)");
// Region split: tokens before the elision boundary vs after it.
const after = sent.messages.slice(sent.boundary);
const afterTok = await count(after[0]?.role === "user" ? after : after.slice(1), "only messages after boundary");
// What is inside the elided region: small results (<1.5k) / heads+tails / user text
let small = 0, kept = 0, ut = 0, inp = 0;
for (const m of sent.messages.slice(0, sent.boundary)) for (const c of m.content) {
  if (c.type === "tool_result") { const n = JSON.stringify(c.content).length; if (n < 1500) small += n; else kept += n; }
  else if (c.type === "text" && m.role === "user") ut += c.text.length;
  else if (c.type === "tool_use") inp += JSON.stringify(c.input).length;
}
console.log(`elided region chars: smallResults=${small} elidedResultRemnants=${kept} userText=${ut} toolInputs=${inp}`);
console.log(`thinking=${full - noThink} toolResults=${full - noResults} toolInputs=${full - noInputs} dedupe+elide saved=${raw0 - full}`);
