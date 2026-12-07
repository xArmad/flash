#!/usr/bin/env node
/**
 * Ask the goal's judge model, through the same Flash endpoint a chat uses.
 *
 * Standalone so the hook can pipe a prompt straight into it:
 *   echo "<prompt>" | node bridge/goal-ask.mjs            (model: claude-haiku-5-5)
 *
 *   node bridge/goal-ask.mjs --model claude-haiku-5-5 < prompt.txt
 *
 * Why a second model and not the one doing the work: Claude Code's docs say
 * completion is "decided by a fresh model rather than the one doing the work"
 * (code.claude.com/docs/en/goal). The judge here is the cheapest Claude row
 * Flash carries, it never calls tools, and it answers with strict JSON.
 *
 * Endpoint selection mirrors the interactive path: FLASH_GOAL_API_URL wins;
 * otherwise the local provider host (:8766 /v1/messages); otherwise the
 * Claude transport (:8771/v1/messages). A message that the proxy rewrites for
 * the real provider cannot loop back (the proxy is only in Cursor's path), so
 * :8766/:8771 are safe to call directly.
 *
 * Prints the model's raw answer on stdout; the hook parses the JSON out of it.
 * Exit 2 with a sentence on stderr when the judge cannot answer — the hook then
 * counts a failed evaluation (three in a row pause the goal, as in Claude Code).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MODEL = process.env.FLASH_GOAL_MODEL || "claude-haiku-5-5";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function readStdin() {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

/** The OAuth token Flash already holds for Claude, if any (never printed). */
function claudeOAuthToken() {
  const candidates = [
    path.join(HERE, "state", "credentials.json"),
    path.join(os.homedir(), ".claude", ".credentials.json"),
  ];
  for (const file of candidates) {
    const j = readJson(file);
    const token = j?.anthropic?.access || j?.claudeAiOauth?.accessToken || j?.accessToken;
    if (typeof token === "string" && token.length > 20) return token;
  }
  return "";
}

export function candidates() {
  const list = [];
  if (process.env.FLASH_GOAL_API_URL) list.push(process.env.FLASH_GOAL_API_URL);
  list.push("http://127.0.0.1:8766/v1/messages", "http://127.0.0.1:8771/v1/messages");
  return list;
}

export async function ask({ prompt, model = DEFAULT_MODEL, url = "" } = {}) {
  const token = claudeOAuthToken();
  const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01" };
  if (token) headers.authorization = `Bearer ${token}`;
  const body = JSON.stringify({
    model,
    max_tokens: Number(process.env.FLASH_GOAL_MAX_TOKENS) || 1500,
    // No sampling parameters: `temperature` is refused for current Claude
    // models ("`temperature` is deprecated for this model"), and a judge wants
    // the model's default anyway.
    messages: [{ role: "user", content: prompt }],
  });
  const targets = url ? [url] : candidates();
  const errors = [];
  for (const target of targets) {
    try {
      const r = await fetch(target, { method: "POST", headers, body, signal: AbortSignal.timeout(Number(process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS) || 90000) });
      const text = await r.text();
      if (!r.ok) { errors.push(`${target}: HTTP ${r.status} ${text.slice(0, 160)}`); continue; }
      const answer = answerFromResponse(text);
      if (answer.trim()) return { ok: true, url: target, answer, tokens: usageFromResponse(text) };
      errors.push(`${target}: empty answer`);
    } catch (error) {
      errors.push(`${target}: ${error?.cause?.code || error?.message}`);
    }
  }
  return { ok: false, error: errors.join("; ") };
}

/**
 * The answer text, whether the endpoint answered one JSON object or an SSE
 * stream (the Claude transport streams: `event: content_block_delta` + a
 * `data: {...delta:{text_delta}}` line per chunk).
 */
export function answerFromResponse(text) {
  const raw = String(text ?? "");
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed.content)) {
        return parsed.content.filter((b) => b?.type === "text").map((b) => b.text).join("");
      }
    } catch { /* an SSE stream that starts with '{'? fall through */ }
  }
  let out = "";
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const ev = JSON.parse(payload);
      if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta") out += ev.delta.text || "";
      else if (ev?.type === "content_block_start" && ev.content_block?.type === "text") out += ev.content_block.text || "";
    } catch { /* not a JSON data line */ }
  }
  return out;
}

/** Total tokens reported by the stream, if any (input + output + cache). */
export function usageFromResponse(text) {
  const raw = String(text ?? "");
  let total = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    try {
      const ev = JSON.parse(line.slice(5).trim());
      const u = ev?.usage || ev?.message?.usage;
      if (u) total = Math.max(total, Number(u.input_tokens || 0) + Number(u.output_tokens || 0) + Number(u.cache_creation_input_tokens || 0) + Number(u.cache_read_input_tokens || 0));
    } catch { /* not JSON */ }
  }
  return total;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const prompt = readStdin();
  if (!prompt.trim()) { process.stderr.write("goal-ask: empty prompt\n"); process.exit(2); }
  const result = await ask({ prompt, model: arg("--model", DEFAULT_MODEL), url: arg("--url", "") });
  if (!result.ok) { process.stderr.write(`goal-ask: ${result.error}\n`); process.exit(2); }
  try { process.stderr.write(`goal-ask usage: ${JSON.stringify({ tokens: result.tokens || 0 })}\n`); } catch { /* optional */ }
  process.stdout.write(`${result.answer}\n`);
}
