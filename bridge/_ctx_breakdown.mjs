// §62 measurement: what is the live Claude context made of, and how much of
// it is losslessly removable? Reads a the engine session jsonl (the exact history the engine
// sends to the Claude service), walks the leaf→root chain, keeps everything
// after the last compaction, applies context_edit removals, then buckets chars.
//
// Usage: node _ctx_breakdown.mjs <session.jsonl>
import { readFileSync } from "node:fs";
import { compactToolText } from "./tool-result-compact.mjs";

const file = process.argv[2];
const entries = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const byId = new Map(entries.map((e) => [e.id, e]));
const removed = new Set(entries.filter((e) => e.type === "context_edit" && e.replacement == null).map((e) => e.targetId));
// leaf = last entry; walk parents
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
let start = 0;
chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
const live = chain.slice(start).filter((e) => e.type === "message" && !removed.has(e.id));

const b = {}; // bucket -> chars
const add = (k, n) => { b[k] = (b[k] || 0) + n; };
const toolCount = {};
const seenResults = new Map();
let dupChars = 0;
let compactSaved = 0;
const savedBy = {};
for (const e of live) {
  const m = e.message;
  const content = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
  for (const c of content) {
    if (m.role === "toolResult") {
      const name = m.toolName || "?";
      toolCount[name] = (toolCount[name] || 0) + 1;
      if (c.type === "text") {
        const t = c.text || "";
        add(`toolResult:${name}`, t.length);
        if (seenResults.has(t) && t.length > 400) dupChars += t.length;
        else seenResults.set(t, true);
        const out = compactToolText(t, name);
        const s = t.length - out.length;
        compactSaved += s;
        savedBy[name] = (savedBy[name] || 0) + s;
      } else if (c.type === "image") add("toolResult:image(b64)", (c.data || "").length);
    } else if (c.type === "thinking") {
      add(`${m.role}:thinking.text`, (c.thinking || "").length);
      add(`${m.role}:thinking.signature`, (c.thinkingSignature || c.signature || "").length);
    } else if (c.type === "toolCall") add(`${m.role}:toolCall.args`, JSON.stringify(c.arguments || {}).length);
    else if (c.type === "text") add(`${m.role}:text`, (c.text || "").length);
    else if (c.type === "image") add(`${m.role}:image(b64)`, (c.data || "").length);
    else add(`${m.role}:${c.type}`, JSON.stringify(c).length);
  }
}
const total = Object.values(b).reduce((a, x) => a + x, 0);
console.log(`live messages=${live.length} totalChars=${total} (after compaction idx ${start})`);
for (const [k, v] of Object.entries(b).sort((x, y) => y[1] - x[1])) console.log(`${String(v).padStart(9)} ${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`);
console.log("tool counts:", JSON.stringify(toolCount));
console.log(`exact-duplicate tool results (>400 chars): ${dupChars} chars (${(100 * dupChars / total).toFixed(1)}%)`);
console.log(`compactToolText saves: ${compactSaved} chars (${(100 * compactSaved / total).toFixed(1)}%) by tool: ${JSON.stringify(savedBy)}`);
