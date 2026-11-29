/**
 * @proof-kind state  (B checks are statistics over the LIVE claude-wire.log)
 * §60 proof — A20 context editing no longer forces full-history cache rewrites.
 *
 * Part A (behaviour): apiRequestBody() on real-shaped bodies.
 *   - default context_management is the overflow guard: trigger 800k,
 *     clear_at_least 200k, keep 10, same exclude list.
 *   - a Pi-supplied context_management still wins.
 *   - the §49 cache-marker layout is untouched (tools 1h, system 1h, [N-3], [N-1]).
 *   - the stable prompt prefix (system[0] "You are Claude Code") is unchanged.
 * Part B (evidence): claude-wire.log replay. Every "drift" row (cacheRead fell
 *   to the tools+system prefix within 5 min, same convo) must show the
 *   context-edit signature: promptChars grew while billed input shrank. The
 *   proof prints the cost those rows carried; if the log has none it skips.
 * Part C (noteWire): a usage object with context_management.applied_edits
 *   produces clearedInputTokens / clearedToolUses on the wire row (source check).
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { apiRequestBody } from "./claude-desktop.mjs";

let pass = 0;
let fail = 0;
const check = (label, cond, extra = "") => {
  if (cond) { pass += 1; console.log(`pass  ${label}`); }
  else { fail += 1; console.log(`FAIL  ${label} ${extra}`); }
};

// ---------- Part A ----------
const tool = (name) => ({ name, description: name, input_schema: { type: "object", properties: {} } });
const mk = (n) => {
  const messages = [];
  for (let i = 0; i < n; i += 1) {
    messages.push(i % 2 === 0
      ? { role: "user", content: [{ type: "text", text: `u${i}` }] }
      : { role: "assistant", content: [{ type: "text", text: `a${i}` }] });
  }
  return { model: "claude-opus-5-5", system: [{ type: "text", text: "sys" }], tools: [tool("Read"), tool("Shell")], messages };
};

const b1 = apiRequestBody(mk(9));
const edit = b1.context_management?.edits?.[0];
check("A1 default edit is clear_tool_uses_20250919", edit?.type === "clear_tool_uses_20250919");
check("A2 trigger is 800k input tokens", edit?.trigger?.type === "input_tokens" && edit?.trigger?.value === 800_000, JSON.stringify(edit?.trigger));
check("A3 clear_at_least is 200k input tokens", edit?.clear_at_least?.value === 200_000, JSON.stringify(edit?.clear_at_least));
check("A4 keep stays 10 tool uses", edit?.keep?.type === "tool_uses" && edit?.keep?.value === 10);
check("A5 exclude list unchanged", JSON.stringify(edit?.exclude_tools) === JSON.stringify(["cc_memory", "memory", "Read", "cc_skill", "web_search", "web_fetch"]));
check("A6 a clear must free >= 25% of the trigger (pays for a rewrite at the window edge)", edit.clear_at_least.value / edit.trigger.value >= 0.25);

const hk = apiRequestBody({ ...mk(5), model: "claude-haiku-4-5-20251001" }).context_management?.edits?.[0];
check("A6b 200k-window Haiku 4.5 keeps a scaled overflow guard (160k / 60k)", hk?.trigger?.value === 160_000 && hk?.clear_at_least?.value === 60_000, JSON.stringify(hk?.trigger));
const op47 = apiRequestBody({ ...mk(5), model: "claude-opus-4-7" }).context_management?.edits?.[0];
check("A6c Opus 4.7 (1M window, max seen 766k) gets the 800k guard", op47?.trigger?.value === 800_000);

const own = { edits: [{ type: "clear_tool_uses_20250919", trigger: { type: "input_tokens", value: 123 } }] };
const b2 = apiRequestBody({ ...mk(5), context_management: own });
check("A7 Pi-supplied context_management wins", b2.context_management?.edits?.[0]?.trigger?.value === 123);

const markers = [];
b1.tools.forEach((t, i) => t.cache_control && markers.push(`t${i}:${t.cache_control.ttl || "5m"}`));
b1.system.forEach((s, i) => s.cache_control && markers.push(`s${i}:${s.cache_control.ttl || "5m"}`));
b1.messages.forEach((m, i) => (m.content || []).forEach((c) => c.cache_control && markers.push(`m${i}:${c.cache_control.ttl || "5m"}`)));
const n = b1.messages.length;
check("A8 §49 marker layout intact (tools 1h, system 1h, [N-3], [N-1])",
  markers.length === 4 && markers.some((x) => /^t\d+:1h$/.test(x)) && markers.some((x) => /^s\d+:1h$/.test(x))
  && markers.includes(`m${n - 3}:5m`) && markers.includes(`m${n - 1}:5m`), markers.join(","));
check("A9 stable prompt prefix untouched (system[0] is the Claude Code prefix)", String(b1.system[0]?.text || "").startsWith("You are Claude Code"));

// ---------- Part B ----------
const wire = join(import.meta.dirname, "claude-wire.log");
if (!existsSync(wire)) {
  console.log("skip  B (no claude-wire.log)");
} else {
  const reqs = new Map();
  const rows = [];
  for (const line of readFileSync(wire, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r.promptChars != null && r.requestId) { reqs.set(r.requestId, r); continue; }
    if (r.cacheRead == null && r.cacheWrite == null) continue;
    rows.push({ ...r, t: Date.parse(r.at), req: reqs.get(r.requestId) });
  }
  const billed = (x) => (x.cacheRead || 0) + (x.cacheWrite || 0) + (x.inputTokens || 0);
  let drift = 0; let signed = 0; let driftWrite = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const p = rows[i - 1]; const r = rows[i];
    if (!p.req || !r.req || r.t - p.t > 300_000) continue;
    const dPc = r.req.promptChars - p.req.promptChars;
    // same conversation, small growth, and the read collapsed to < 10% of the previous prefix
    if (dPc < 0 || dPc > 200_000 || billed(p) < 100_000) continue;
    if ((r.cacheRead || 0) > billed(p) * 0.1) continue;
    drift += 1; driftWrite += r.cacheWrite || 0;
    if (billed(r) < billed(p)) signed += 1;
  }
  console.log(`info  B wire replay: drift rows=${drift} with clear signature=${signed} rewriteTokens=${driftWrite}`);
  check("B1 >= 80% of >100k same-convo drift rows carry the clear signature (chars up, billed down)",
    drift === 0 || signed / drift >= 0.8, `${signed}/${drift}`);
}

// ---------- Part C ----------
const src = readFileSync(join(import.meta.dirname, "claude-desktop.mjs"), "utf8");
check("C1 noteWire records clearedInputTokens from applied_edits", /row\.clearedInputTokens\s*=/.test(src) && /applied_edits/.test(src));
check("C2 stream handler captures message_delta context_management", /event\.context_management \|\| event\.delta\?\.context_management/.test(src));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
