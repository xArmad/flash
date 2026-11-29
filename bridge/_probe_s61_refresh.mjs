#!/usr/bin/env node
// §61 live probe (slow, ~7.5 min): does a max_tokens:0 ping actually REFRESH
// the 5-minute TTL?
//   t=0     write body A and control body B (5m marker on last message; no 1h
//           marker at all so nothing else keeps them alive)
//   t=240s  ping A (max_tokens 0)
//   t=430s  real request on A and B
// Expect: A reads its whole prefix (ping refreshed it, 430s > 300s TTL);
//         B misses (cache_read 0, rewrite) -> control proves the TTL lapsed.
import { readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const LOG = join(import.meta.dirname, "_probe_s61_refresh.log");
const log = (s) => { const l = `${new Date().toISOString()} ${s}`; console.log(l); appendFileSync(LOG, l + "\n"); };
const MODEL = process.argv[2] || "claude-opus-5-5";
const token = String((JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic || {}).access || "");
const BETAS = "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,extended-cache-ttl-2025-04-11,context-management-2025-06-27";

async function call(body) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": BETAS },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  const u = j.usage || {};
  return { status: res.status, read: u.cache_read_input_tokens || 0, write: u.cache_creation_input_tokens || 0, out: u.output_tokens || 0, err: res.status !== 200 ? JSON.stringify(j).slice(0, 200) : undefined };
}
const mk = (tag, maxTokens) => ({
  model: MODEL, max_tokens: maxTokens, stream: false,
  system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
  thinking: { type: "adaptive" }, output_config: { effort: "high" },
  messages: [{ role: "user", content: [{ type: "text", text: `${tag} ${randomUUID()} ` + "Stable history line for refresh probe. ".repeat(900) }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "Say pong.", cache_control: { type: "ephemeral" } }] }],
});
const A = mk("A", 1024), B = mk("B", 1024);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
log(`start model=${MODEL}`);
log(`A write ${JSON.stringify(await call(A))}`);
log(`B write ${JSON.stringify(await call(B))}`);
await sleep(240_000 - (Date.now() - t0));
log(`A ping  ${JSON.stringify(await call({ ...A, max_tokens: 0 }))}`);
await sleep(430_000 - (Date.now() - t0));
const ra = await call(A), rb = await call(B);
log(`A after ${Math.round((Date.now() - t0) / 1000)}s ${JSON.stringify(ra)}`);
log(`B after (control) ${JSON.stringify(rb)}`);
const ok = ra.read > 5000 && ra.write < 100 && rb.read === 0;
log(ok ? "REFRESH PROBE OK" : "REFRESH PROBE FAIL");
process.exitCode = ok ? 0 : 1;
