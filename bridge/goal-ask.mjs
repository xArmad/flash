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

/**
 * Call the DeepSeek row through the engine's external API (/byok/v1/chat/completions).
 * The switch lives in Flash's engine settings (`external_api: {enabled, api_key}`),
 * read by the engine itself; this never touches any other setting.
 *
 *   FLASH_GOAL_DS=1  turns the judge to DeepSeek
 *   FLASH_GOAL_DS_KEY (optional) uses a specific engine API key
 *
 * Why it may answer 402 while the interactive chat works: the DeepSeek row's
 * upstream (opencode.ai) enforces its own Go limit and balance per account,
 * separately from Cursor's inference route. A 402 is the provider, not Flash.
 */
export async function askDeepSeek({ prompt, model = process.env.FLASH_GOAL_DS_MODEL || "deepseek-v4.1-flash", endpoint = "", effort = "" } = {}) {
  const port = Number(process.env.FLASH_GOAL_DS_PORT) || 56374;
  const url = endpoint || `http://127.0.0.1:${port}/byok/v1/chat/completions`;
  const key = process.env.FLASH_GOAL_DS_KEY || (await engineExternalKey());
  if (!key) return { ok: false, error: "external API is disabled or has no key (enable it in Flash's settings)" };
  const level = String(effort || process.env.FLASH_GOAL_DS_EFFORT || "").trim().toLowerCase();
  // DeepSeek V4.1 Flash accepts reasoning_effort low|high|max (high is the
  // provider default when thinking is on); thinking itself is toggled in the body.
  const body = JSON.stringify({
    model,
    max_tokens: Number(process.env.FLASH_GOAL_MAX_TOKENS) || 1500,
    messages: [{ role: "user", content: prompt }],
    ...(level ? { reasoning_effort: level, thinking: { type: "enabled" } } : {}),
  });
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "x-opencode-session": `flash-goal-${Date.now()}` },
      body,
      signal: AbortSignal.timeout(Number(process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS) || 90000),
    });
    const text = await r.text();
    if (!r.ok) return { ok: false, error: `HTTP ${r.status} ${text.slice(0, 300)}` };
    const parsed = JSON.parse(text);
    const answer = parsed?.choices?.[0]?.message?.content ?? "";
    if (typeof answer === "string" && answer.trim()) return { ok: true, url, answer, effort: level || "(provider default)", tokens: Number(parsed?.usage?.total_tokens) || 0 };
    return { ok: false, error: `empty answer from ${url}` };
  } catch (error) {
    return { ok: false, error: `${url}: ${error?.cause?.code || error?.message}` };
  }
}

/** The engine's external-API key, read from its own database (never printed). */
export async function engineExternalKey() {
  try {
    const dbPath = path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
    const tmp = path.join(os.tmpdir(), `flash-goal-key-${process.pid}-${Date.now()}.db`);
    fs.copyFileSync(dbPath, tmp);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(tmp, { readOnly: true });
    try {
      const row = db.prepare("select value_json from service_settings where setting_key='external_api'").get();
      if (!row) return "";
      const s = JSON.parse(row.value_json);
      return s?.enabled && typeof s.api_key === "string" ? s.api_key : "";
    } finally {
      db.close();
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    return "";
  }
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
  const useDeepSeek = process.env.FLASH_GOAL_DS === "1" || process.argv.includes("--deepseek");
  const result = useDeepSeek
    ? await askDeepSeek({ prompt, model: arg("--model", process.env.FLASH_GOAL_DS_MODEL || "deepseek-v4.1-flash"), endpoint: arg("--url", "") })
    : await ask({ prompt, model: arg("--model", DEFAULT_MODEL), url: arg("--url", "") });
  if (!result.ok) { process.stderr.write(`goal-ask: ${result.error}\n`); process.exit(2); }
  try { process.stderr.write(`goal-ask usage: ${JSON.stringify({ tokens: result.tokens || 0 })}\n`); } catch { /* optional */ }
  process.stdout.write(`${result.answer}\n`);
}


