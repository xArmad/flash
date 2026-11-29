// §64b sweep: stale-elide policy on the real session replay, measured in
// TOKEN-BEARING chars (thinking excluded: it costs ~0 input tokens per
// count_tokens). Cost per request = rw*sent + (1.25-rw)*rewritten-suffix on a
// jump. Reports net saving vs no elision (after §62 dedupe) at rw 0.05 / 0.1.
// Usage: node _s64_sweep.mjs [maxRequests]
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { elideStale, tokenBearingChars } from "./stale-elide.mjs";
import { dedupeContext } from "./context-dedupe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "pi-sessions");
const file = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic")).map((f) => path.join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const entries = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const byId = new Map(entries.map((e) => [e.id, e]));
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
const segments = [];
let cur = [];
for (const e of chain) {
  if (e.type === "compaction") { if (cur.length) segments.push(cur); cur = [{ role: "user", content: [{ type: "text", text: String(e.summary || "summary") }] }]; continue; }
  if (e.type !== "message") continue;
  const m = e.message;
  if (m.role === "toolResult") cur.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: (m.content || []).filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) }] });
  else if (m.role === "user") cur.push({ role: "user", content: Array.isArray(m.content) ? m.content.filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) : [{ type: "text", text: String(m.content) }] });
  else if (m.role === "assistant") {
    const content = [];
    for (const c of m.content || []) {
      if (c.type === "thinking") content.push({ type: "thinking", thinking: c.thinking || "", signature: c.thinkingSignature || "" });
      else if (c.type === "text") content.push({ type: "text", text: c.text });
      else if (c.type === "toolCall") content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments || {} });
    }
    cur.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "." }] });
  }
}
if (cur.length) segments.push(cur);
const requests = [];
for (const hist of segments) {
  const seg = [];
  const full = dedupeContext(hist).messages; // dedupe is prefix-stable: slice == dedupe(slice)
  for (let k = 1; k <= full.length; k += 1) if (full[k - 1].role === "user") seg.push(full.slice(0, k));
  requests.push(seg);
}
const size = (msgs) => msgs.reduce((s, m) => s + tokenBearingChars(m), 0);
const grid = [
  { keepTailChars: 140_000, jumpChars: 120_000 },
  { keepTailChars: 140_000, jumpChars: 120_000, minResultChars: 800, resultHead: 500, resultTail: 250, minInputChars: 800 },
  { keepTailChars: 100_000, jumpChars: 120_000 },
  { keepTailChars: 100_000, jumpChars: 120_000, minResultChars: 800, resultHead: 500, resultTail: 250, minInputChars: 800 },
  { keepTailChars: 100_000, jumpChars: 80_000, minResultChars: 800, resultHead: 500, resultTail: 250, minInputChars: 800 },
  { keepTailChars: 140_000, jumpChars: 200_000, minResultChars: 800, resultHead: 500, resultTail: 250, minInputChars: 800 },
  { keepTailChars: 120_000, jumpChars: 160_000, minResultChars: 800, resultHead: 500, resultTail: 250, minInputChars: 800 },
];
let base = 0;
for (const seg of requests) for (const part of seg) base += size(part);
for (const opts of grid) {
  let now = 0, rewrite = 0, jumps = 0;
  for (const seg of requests) {
    let prev = null, prevB = 0;
    for (const part of seg) {
      const o = elideStale(part, opts);
      now += size(o.messages);
      if (prev && o.boundary !== prevB) {
        jumps += 1;
        let first = 0;
        while (first < prev.length && JSON.stringify(prev[first]) === JSON.stringify(o.messages[first])) first += 1;
        rewrite += size(o.messages.slice(first));
      }
      prev = o.messages; prevB = o.boundary;
    }
  }
  const net = (rw) => (100 * (rw * base - (rw * now + (1.25 - rw) * rewrite)) / (rw * base)).toFixed(1);
  const label = Object.entries(opts).map(([k, v]) => `${k.replace(/Chars|result/g, "")}=${v / 1000}k`).join(" ");
  console.log(`${label} jumps=${jumps} readSaved=${(100 * (base - now) / base).toFixed(1)}% net@0.05=${net(0.05)}% net@0.1=${net(0.1)}%`);
}
