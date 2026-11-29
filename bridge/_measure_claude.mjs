import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "pi-sessions");
const files = readdirSync(dir)
  .filter((n) => n.endsWith(".jsonl") && n.includes("--anthropic"))
  .map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs, s: statSync(join(dir, n)).size }))
  .sort((a, b) => b.t - a.t);
console.log("anthropic session logs:", files.slice(0, 4).map((f) => `${f.n.slice(0, 40)} ${f.s}`));
const f = files[0];
const lines = readFileSync(join(dir, f.n), "utf8").split(/\r?\n/).filter(Boolean);
console.log("lines", lines.length);
const byKind = {};
const big = [];
let first = null;
for (const line of lines) {
  let o;
  try { o = JSON.parse(line); } catch { continue; }
  const m = o.message || o;
  const role = m.role || o.type || "?";
  const content = m.content;
  let len = 0;
  if (typeof content === "string") len = content.length;
  else if (Array.isArray(content)) {
    for (const b of content) {
      const l = JSON.stringify(b).length;
      len += l;
      const k = `${role}:${b?.type}`;
      byKind[k] = (byKind[k] || 0) + l;
    }
  }
  if (!first && role === "user") first = { len, head: String(typeof content === "string" ? content : JSON.stringify(content)).slice(0, 200) };
  if (len > 8000) big.push({ role, len, head: JSON.stringify(content).slice(0, 120) });
}
console.log("bytes by kind", byKind);
console.log("first user", first);
console.log("messages over 8 KB", big.length, big.slice(0, 8));
const total = Object.values(byKind).reduce((a, b) => a + b, 0);
console.log("transcript chars", total, "~tokens", Math.round(total / 3.5));
