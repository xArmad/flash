// s74 audit: duplicated tagged-context chars across every Pi session file,
// split by provider (file name carries "--anthropic-" for Claude chats; the
// session header / model_change rows carry the provider otherwise).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "pi-sessions");
const TAG_RE = /<([a-z][a-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
const rows = [];
for (const name of readdirSync(DIR).filter((f) => f.endsWith(".jsonl"))) {
  const full = join(DIR, name);
  const size = statSync(full).size;
  if (size < 50_000) continue;
  let provider = name.includes("--anthropic-") ? "anthropic" : "";
  const seen = new Set();
  let userChars = 0, dup = 0, users = 0, bigUsers = 0;
  for (const line of readFileSync(full, "utf8").split("\n")) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!provider && row.type === "model_change" && row.provider) provider = row.provider;
    const msg = row.message;
    if (!provider && msg?.role === "assistant" && msg.provider) provider = msg.provider;
    if (msg?.role !== "user") continue;
    const text = typeof msg.content === "string" ? msg.content
      : (msg.content || []).filter((p) => p?.type === "text").map((p) => p.text).join("\n");
    users += 1;
    userChars += text.length;
    if (text.length > 20_000) bigUsers += 1;
    for (const m of text.matchAll(TAG_RE)) {
      if (m[0].length < 300) continue;
      if (seen.has(m[0])) dup += m[0].length;
      seen.add(m[0]);
    }
  }
  rows.push({ name: name.slice(0, 60), provider: provider || "?", mb: (size / 1e6).toFixed(1), users, bigUsers, userChars, dup, pct: userChars ? (100 * dup / userChars).toFixed(1) : "0" });
}
rows.sort((a, b) => b.dup - a.dup);
for (const r of rows.slice(0, 25)) console.log(`${r.provider.padEnd(11)} ${r.mb.padStart(5)}MB users=${String(r.users).padStart(4)} big=${String(r.bigUsers).padStart(3)} dup=${String(r.dup).padStart(8)} (${r.pct}%) ${r.name}`);
const sum = (p) => rows.filter((r) => r.provider === p).reduce((a, r) => ({ u: a.u + r.userChars, d: a.d + r.dup, n: a.n + 1 }), { u: 0, d: 0, n: 0 });
for (const p of [...new Set(rows.map((r) => r.provider))]) { const s = sum(p); console.log(`TOTAL ${p}: files=${s.n} userChars=${s.u} dup=${s.d} (${s.u ? (100 * s.d / s.u).toFixed(1) : 0}%)`); }
