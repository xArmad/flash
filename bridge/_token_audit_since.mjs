#!/usr/bin/env node
// §61 helper: print compact usage rows from claude-wire.log since a timestamp.
// Usage: node _token_audit_since.mjs 2026-11-01T07:45:46Z
import { readFileSync } from "node:fs";
import { join } from "node:path";

const since = Date.parse(process.argv[2] || new Date(Date.now() - 3600_000).toISOString());
const file = join(import.meta.dirname, "claude-wire.log");
const reqs = new Map();
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (!(Date.parse(r.at) >= since)) continue;
  if (r.promptChars != null && r.requestId) { reqs.set(r.requestId, r); continue; }
  if (r.cacheRead == null && r.cacheWrite == null && r.inputTokens == null) continue;
  const q = reqs.get(r.requestId) || {};
  console.log([
    r.at.slice(11, 19), r.model, `conv=${String(q.conversationId || q.convo || r.conversationId || "").slice(0, 8)}`,
    `msgs=${q.messages ?? q.messageCount ?? "?"}`, `pc=${q.promptChars ?? "?"}`,
    `in=${r.inputTokens}`, `r=${r.cacheRead}`, `w5=${r.cacheWrite5m ?? r.cacheWrite}`, `w1h=${r.cacheWrite1h ?? 0}`,
    `out=${r.outputTokens}`, r.clearedInputTokens ? `CLEARED=${r.clearedInputTokens}` : "",
  ].join(" "));
}
const keys = new Set();
for (const q of reqs.values()) for (const k of Object.keys(q)) keys.add(k);
console.log("req keys:", [...keys].join(","));
