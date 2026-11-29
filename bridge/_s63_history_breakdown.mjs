// §63 measurement: what is inside the history that every request re-reads?
// Reads the newest pi-sessions/*anthropic*.jsonl, rebuilds the active chain
// (after the last compaction) and buckets chars by block kind / tool / age.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dedupeContext } from "./context-dedupe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const sessDir = path.join(here, "pi-sessions");
const pick = process.argv[2];
const files = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic"))
  .map((f) => path.join(sessDir, f)).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
const sessFile = pick ? files.find((f) => f.includes(pick)) : files[0];
console.log("file", path.basename(sessFile), "size", statSync(sessFile).size);
const entries = readFileSync(sessFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const types = {};
for (const e of entries) types[e.type] = (types[e.type] || 0) + 1;
console.log("entry types", JSON.stringify(types));
const byId = new Map(entries.map((e) => [e.id, e]));
const chain = [];
for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
chain.reverse();
let start = 0;
chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
console.log("chain", chain.length, "start(after compaction)", start);
const blockKinds = {};
for (const e of chain.slice(start)) {
  if (e.type !== "message") continue;
  for (const c of (Array.isArray(e.message.content) ? e.message.content : [])) {
    const k = `${e.message.role}:${c.type}`;
    blockKinds[k] = (blockKinds[k] || 0) + 1;
  }
}
console.log("block kinds", JSON.stringify(blockKinds));

const toolName = new Map();
const hist = [];
const meta = [];
for (const e of chain.slice(start)) {
  if (e.type !== "message") continue;
  const m = e.message;
  if (m.role === "toolResult") {
    hist.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: (m.content || []).filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) }] });
    meta.push({ kind: "tool_result", tool: toolName.get(m.toolCallId) || m.toolName || "?" , images: (m.content || []).filter((c) => c.type === "image").length });
  } else if (m.role === "user") {
    hist.push({ role: "user", content: Array.isArray(m.content) ? m.content.filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) : [{ type: "text", text: String(m.content) }] });
    meta.push({ kind: "user" });
  } else if (m.role === "assistant") {
    const content = [];
    let think = 0;
    for (const c of m.content || []) {
      if (c.type === "text") content.push({ type: "text", text: c.text });
      else if (c.type === "thinking") { think += (c.thinking || "").length + (c.thinkingSignature || c.signature || "").length; content.push({ type: "thinking", thinking: c.thinking || "", signature: c.thinkingSignature || c.signature || "" }); }
      else if (c.type === "toolCall") { toolName.set(c.id, c.name); content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments || {} }); }
    }
    hist.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "." }] });
    meta.push({ kind: "assistant", think });
  }
}
let out = dedupeContext(hist).messages;
// ELIDE=1: also apply §63 stale elision, to see what the live request carries.
if (process.env.ELIDE) {
  const { elideStale } = await import("./stale-elide.mjs");
  const r = elideStale(out);
  console.log("elide boundary", r.boundary, "saved", r.savedChars);
  out = r.messages;
}
const total = JSON.stringify(out).length;
console.log("messages", out.length, "chars after dedupe", total, "~tokens", Math.round(total / 3.6));
const buckets = {};
const add = (k, n) => { buckets[k] = (buckets[k] || 0) + n; };
const N = out.length;
const ageBuckets = {};
out.forEach((m, i) => {
  const age = N - i;
  const ab = age <= 20 ? "0-20" : age <= 60 ? "21-60" : age <= 150 ? "61-150" : age <= 300 ? "151-300" : "300+";
  for (const c of m.content) {
    const n = JSON.stringify(c).length;
    let k;
    if (c.type === "tool_result") k = `tool_result:${meta[i].tool}`;
    else if (c.type === "tool_use") k = `tool_use:${c.name}`;
    else if (c.type === "thinking") k = "thinking";
    else k = `${m.role}:text`;
    add(k, n);
    ageBuckets[ab] = ageBuckets[ab] || {};
    const kk = c.type === "tool_result" ? "tool_result" : c.type === "tool_use" ? "tool_use" : c.type === "thinking" ? "thinking" : `${m.role}:text`;
    ageBuckets[ab][kk] = (ageBuckets[ab][kk] || 0) + n;
  }
});
const rows = Object.entries(buckets).sort((a, b) => b[1] - a[1]);
for (const [k, v] of rows.slice(0, 30)) console.log(k.padEnd(40), String(v).padStart(9), (100 * v / total).toFixed(1) + "%");
console.log("by age (messages from end):");
for (const [k, v] of Object.entries(ageBuckets)) console.log(" ", k.padEnd(8), JSON.stringify(v));
// tool_use input sizes for Write/Edit (content re-sent forever)
const big = [];
out.forEach((m, i) => m.content.forEach((c) => { const n = JSON.stringify(c).length; if (n > 8000) big.push({ i, age: N - i, type: c.type, name: c.name || meta[i].tool, n }); }));
big.sort((a, b) => b.n - a.n);
console.log("largest blocks:", JSON.stringify(big.slice(0, 25)));
