// §63 parameter sweep for stale-elide on the real Pi session replay.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { elideStale } from "./stale-elide.mjs";
import { dedupeContext } from "./context-dedupe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sessDir = path.join(here, "pi-sessions");
const files = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic"))
  .map((f) => path.join(sessDir, f)).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
const entries = readFileSync(files[0], "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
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
// precompute deduped request prefixes once
const requests = [];
for (const hist of segments) {
  const seg = [];
  for (let k = 1; k <= hist.length; k += 1) if (hist[k - 1].role === "user") seg.push(dedupeContext(hist.slice(0, k)).messages);
  requests.push(seg);
}
const grid = [];
for (const keep of [120_000, 180_000, 260_000]) for (const jump of [100_000, 200_000, 400_000]) grid.push({ keepTailChars: keep, jumpChars: jump });
for (const opts of grid) {
  let base = 0, now = 0, rewrite = 0, jumps = 0;
  for (const seg of requests) {
    let prev = null, prevB = 0;
    for (const part of seg) {
      const o = elideStale(part, opts);
      base += JSON.stringify(part).length;
      now += JSON.stringify(o.messages).length;
      if (prev && o.boundary !== prevB) {
        jumps += 1;
        let first = 0;
        while (first < prev.length && JSON.stringify(prev[first]) === JSON.stringify(o.messages[first])) first += 1;
        rewrite += JSON.stringify(o.messages.slice(first)).length;
      }
      prev = o.messages; prevB = o.boundary;
    }
  }
  const net = (rw) => (100 * (rw * base - (rw * now + (1.25 - rw) * rewrite)) / (rw * base)).toFixed(1);
  console.log(`keep=${opts.keepTailChars} jump=${opts.jumpChars} jumps=${jumps} readSaved=${(100 * (base - now) / base).toFixed(1)}% net@0.05=${net(0.05)}% net@0.1=${net(0.1)}% net@0.25=${net(0.25)}%`);
}
