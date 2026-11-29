/**
 * Probe each anthropic-beta flag against the OAuth token in auth.json.
 *
 * Writes to bridge/claude-messages-probe.log and prints a summary. One tiny
 * call per flag so a reject does not blow the five-hour budget. Read-only
 * for the project: no transport wiring is changed, no state is written.
 *
 * The probe is cheap but gives the one honest signal we have: a 400 with
 * "Unexpected value(s) `foo` for the `anthropic-beta` header" means the
 * server refused the flag; a 200 means it was accepted (though for some
 * flags you must also send a config block for the feature to do anything,
 * and that is a separate test, see cache test below).
 */
import { readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

const AUTH_PATH = process.env.FLASH_AUTH_JSON || "C:\\Users\\armad\\.pi\\agent\\auth.json";
const LOG_PATH = join(import.meta.dirname, "claude-messages-probe.log");
const MODEL = process.env.FLASH_CLAUDE_MODEL || "claude-sonnet-5-5";

const BETAS = [
  "oauth-2025-04-20",
  "prompt-caching-2024-07-31",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "context-management-2025-06-27",
  "context-1m-2025-08-07",
  "output-128k-2025-02-19",
  "compact-2026-09-04",
  "extended-cache-ttl-2025-04-11",
  "files-api-2025-04-14",
  // Known-bad to confirm the probe actually detects rejection.
  "zzz-definitely-not-real-2026-10-29",
];

let auth;
try { auth = JSON.parse(readFileSync(AUTH_PATH, "utf8")).anthropic || {}; }
catch { auth = {}; }
const token = String(auth.access ?? "");
if (auth.type !== "oauth" || !token.startsWith("sk-ant-oat")) {
  console.log(JSON.stringify({ error: "no-oat-token" }));
  process.exitCode = 2;
}

const headersBase = {
  "content-type": "application/json",
  accept: "application/json",
  authorization: `Bearer ${token}`,
  "anthropic-version": "2023-06-01",
};

async function probeBeta(betaCombo) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { ...headersBase, "anthropic-beta": betaCombo },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1,
      system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "." }],
    }),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return {
    beta: betaCombo,
    status: res.status,
    error: res.ok ? null : String(json?.error?.message || text).slice(0, 160),
  };
}

const results = [];
for (const beta of BETAS) {
  // Each probe is paired with oauth-2025-04-20 since the OAuth token requires
  // it, but we exclude duplicate when probing oauth-2025-04-20 alone.
  const combo = beta === "oauth-2025-04-20" ? beta : `oauth-2025-04-20,${beta}`;
  const r = await probeBeta(combo);
  results.push(r);
  console.log(JSON.stringify(r));
  await new Promise((r) => setTimeout(r, 150));
}

// Second phase: can we actually get cache_read on a tools array breakpoint?
// Two calls with the same tools+system; the second should read what the first
// wrote. Also tests that `cache_control` on a tool definition is accepted.
async function cacheTest() {
  const beta = "oauth-2025-04-20";
  const body = {
    model: MODEL,
    max_tokens: 1,
    system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } }],
    tools: [
      { name: "echo", description: "Echo text back.", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      { name: "shell", description: "Run a shell command.", input_schema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] }, cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: "pong" }],
  };
  const call = async () => {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { ...headersBase, "anthropic-beta": beta },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, usage: json?.usage || null, error: res.ok ? null : String(json?.error?.message || text).slice(0, 160) };
  };
  const first = await call();
  await new Promise((r) => setTimeout(r, 1000));
  const second = await call();
  return { first, second };
}
const cache = await cacheTest();
console.log(JSON.stringify({ cache }));

const line = JSON.stringify({ at: new Date().toISOString(), kind: "capabilities", results, cache });
appendFileSync(LOG_PATH, `${line}\n`);
