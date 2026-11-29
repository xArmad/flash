#!/usr/bin/env node
// §63 live probe (small, cheap): does Opus 5.5 on this OAuth account accept a
// history whose OLD tool_result was shortened and whose OLDEST thinking block
// was removed, while later thinking blocks are kept?
//   step 1-2: real two-step tool loop -> assistant messages with thinking+signature
//   step 3:   follow-up turn with history unchanged          (control, expect 200)
//   step 4:   same but tool_result #1 elided + thinking #1 removed (expect 200)
//   step 5:   step 4 with thinking-binding-controls beta to read input_transformations
import { readFileSync } from "node:fs";

const MODEL = process.argv[2] || "claude-opus-5-5";
const token = String(JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic?.access || "");
const BASE_BETAS = ["claude-code-20250219", "oauth-2025-04-20", "interleaved-thinking-2025-05-14", "token-efficient-tools-2025-02-19", "context-management-2025-06-27", "extended-cache-ttl-2025-04-11"];
async function call(body, extraBeta) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": [...BASE_BETAS, ...(extraBeta ? [extraBeta] : [])].join(",") },
    body: JSON.stringify({ stream: false, ...body }),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text: text.slice(0, 600) };
}
const system = [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }, { type: "text", text: "Use the tool when asked. Be brief." }];
const tools = [{ name: "lookup", description: "Look up a fact by key. Returns a long report.", input_schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } }];
const base = { model: MODEL, max_tokens: 4096, system, tools, thinking: { type: "adaptive" }, output_config: { effort: process.argv[3] || "high" } };
const report = (k) => `REPORT ${k}\n` + `Line about ${k}: the value is ${k.length * 7}.\n`.repeat(120) + `END ${k}`;

const msgs = [{ role: "user", content: [{ type: "text", text: "Call lookup with key 'alpha'. Take the value V it reports, compute (V*V*13 + 7) mod 97, and call lookup again using that number as the key. Repeat that once more with the second value. Finally tell me all three values." }] }];
const log = [];
for (let step = 0; step < 4; step += 1) {
  const r = await call({ ...base, messages: msgs });
  if (r.status !== 200) { console.log("loop error", r.status, r.text); process.exit(1); }
  msgs.push({ role: "assistant", content: r.json.content });
  log.push({ step, stop: r.json.stop_reason, kinds: r.json.content.map((c) => c.type) });
  const uses = r.json.content.filter((c) => c.type === "tool_use");
  if (!uses.length) break;
  msgs.push({ role: "user", content: uses.map((u) => ({ type: "tool_result", tool_use_id: u.id, content: [{ type: "text", text: report(String(u.input?.key || "x")) }] })) });
}
console.log("loop", JSON.stringify(log));
const thinkingCount = msgs.reduce((n, m) => n + (m.role === "assistant" ? m.content.filter((c) => c.type === "thinking").length : 0), 0);
console.log("thinking blocks in history", thinkingCount);
msgs.push({ role: "user", content: [{ type: "text", text: "Now multiply the two values and answer with just the number." }] });

const control = await call({ ...base, messages: msgs });
console.log("control", control.status, control.json?.usage ? JSON.stringify(control.json.usage) : control.text);

// elide: first tool_result shortened, first assistant message's thinking removed
const edited = JSON.parse(JSON.stringify(msgs));
let didResult = false, didThinking = false;
for (const m of edited) {
  if (!didThinking && m.role === "assistant" && m.content.some((c) => c.type === "thinking")) {
    m.content = m.content.filter((c) => c.type !== "thinking");
    if (!m.content.length) m.content = [{ type: "text", text: "(earlier reasoning omitted)" }];
    didThinking = true;
  }
  if (!didResult && m.role === "user" && m.content[0]?.type === "tool_result") {
    const t = m.content[0].content[0].text;
    m.content[0].content[0].text = t.slice(0, 200) + "\n[… omitted to save context …]\n" + t.slice(-80);
    didResult = true;
  }
}
const ed = await call({ ...base, messages: edited });
console.log("elided", ed.status, ed.json?.usage ? JSON.stringify(ed.json.usage) : ed.text);
console.log("elided answer", JSON.stringify((ed.json?.content || []).filter((c) => c.type === "text").map((c) => c.text)));
const ed2 = await call({ ...base, messages: edited }, "thinking-binding-controls-2026-08-01");
console.log("elided+binding beta", ed2.status, JSON.stringify(ed2.json?.input_transformations ?? ed2.text));
// variant: keep ALL thinking, shorten the LAST tool_result that precedes a
// later thinking block -> that later block fails the prefix check.
const lastThinkIdx = msgs.map((m, i) => (m.role === "assistant" && m.content.some((c) => c.type === "thinking") ? i : -1)).filter((i) => i >= 0).pop();
const v2 = JSON.parse(JSON.stringify(msgs));
let editedIdx = -1;
for (let i = (lastThinkIdx ?? 0) - 1; i >= 0; i -= 1) if (v2[i].role === "user" && v2[i].content[0]?.type === "tool_result") { editedIdx = i; break; }
if (editedIdx >= 0) {
  const t = v2[editedIdx].content[0].content[0].text;
  v2[editedIdx].content[0].content[0].text = t.slice(0, 200) + "\n[… omitted to save context …]\n" + t.slice(-80);
  const r3 = await call({ ...base, messages: v2 }, "thinking-binding-controls-2026-08-01");
  console.log(`mismatch variant (edited msg ${editedIdx}, thinking at ${lastThinkIdx})`, r3.status, JSON.stringify(r3.json?.input_transformations ?? r3.text));
  const r4 = await call({ ...base, messages: v2 });
  console.log("mismatch variant, no beta", r4.status, r4.json?.usage ? `in=${r4.json.usage.input_tokens}` : r4.text);
} else console.log("no thinking block after a tool_result in this run; mismatch variant skipped");
const ok = control.status === 200 && ed.status === 200;
console.log(ok ? "PROBE OK" : "PROBE FAIL");
process.exitCode = ok ? 0 : 1;
