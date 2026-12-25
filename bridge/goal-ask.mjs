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
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MODEL = process.env.FLASH_GOAL_MODEL || "claude-haiku-5-5";

/**
 * The judge never caps its own answer (owner, 2026-12-19: "There should be no
 * cap"). A fixed 1,500 tokens let DeepSeek at high effort spend the whole
 * budget thinking and answer nothing: 3 of 14 judge calls on 2026-12-19 ended
 * `finish_reason: length` with 1,500 reasoning tokens, and the goal paused on
 * "empty answer". DeepSeek gets no `max_tokens` at all, so the provider's own
 * limit applies. Anthropic requires the field, so a Claude judge sends the
 * model's own published output limit from Anthropic's model list (the
 * snapshot Flash already syncs), never a typed number.
 */
function claudeOutputLimit(model) {
  const limit = Number(publishedClaudeModel(model)?.maxTokens);
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/** What Anthropic publishes for one model (output limit, effort levels), from the synced list. */
function publishedClaudeModel(model) {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const file = process.env.FLASH_CLAUDE_MODELS_SNAPSHOT
      || path.join(process.env.FLASH_CLAUDE_ACCOUNTS || path.join(here, "claude-accounts"), "claude-models.json");
    const snapshot = JSON.parse(fs.readFileSync(file, "utf8"));
    return (snapshot.models || []).find((m) => m.id === model) || null;
  } catch {
    return null;
  }
}

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  const next = i >= 0 ? process.argv[i + 1] : "";
  // A flag with no value must not swallow the next flag ("--effort --model x"
  // used to read the model id as the effort and then treat the model as gone).
  return next && !String(next).startsWith("--") ? next : fallback;
}

/**
 * DeepSeek effort is low | high | max and nothing else. Anything else is refused
 * by the provider's own validator mid-call, which spent a request to learn it;
 * refuse before spending one. Empty means "the provider's default".
 *
 * Qwen4 is a different family: its local row publishes low | high | xhigh (no
 * max) with xhigh as the default (2026-12-22, the row's reasoning_levels_json).
 * Claude's levels differ per model and are the ones Anthropic publishes.
 */
export const EFFORTS = ["low", "high", "max"];
export const QWEN_EFFORTS = ["low", "high", "xhigh"];
/** The largest delay AbortSignal.timeout() and undici accept (2^31-1 ms). */
const MAX_TIMER_MS = 2147483647;

export function judgeEffort(value, judge = "deepseek", model = "") {
  const level = String(value ?? "").trim().toLowerCase();
  if (!level) return "";
  const allowed = judge === "claude" ? publishedClaudeModel(model)?.levels || [] : judge === "qwen" ? QWEN_EFFORTS : EFFORTS;
  if (!allowed.length) throw new Error(`${model} publishes no effort levels, got ${JSON.stringify(String(value))}`);
  if (!allowed.includes(level)) {
    throw new Error(`effort must be one of ${allowed.join(" | ")} (or empty for the provider default), got ${JSON.stringify(String(value))}`);
  }
  return level;
}

/**
 * The total wall time the judge may spend. The hook that spawns us kills the
 * whole judge at FLASH_GOAL_JUDGE_TIMEOUT_MS (default 120 s), so the budget
 * keeps a margin for process start, the response read and the exit.
 * FLASH_GOAL_ROW_TIMEOUT_MS bounds a Claude transport target that has another
 * one after it, so a hanging first target cannot leave the second untried.
 */
export function judgeBudgetMs() {
  const outer = timerMs(process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS, 120000);
  const budget = Math.min(Math.max(2000, outer - 2000), MAX_TIMER_MS);
  const row = Math.min(timerMs(process.env.FLASH_GOAL_ROW_TIMEOUT_MS, 30000), budget);
  return { budget, row: Math.max(1, row) };
}

/**
 * A whole, positive millisecond count that AbortSignal.timeout() accepts.
 *
 * Two inherited values used to reach the signal and throw a RangeError inside
 * the row loop, which lost every row and reported nothing: a fraction
 * (FLASH_GOAL_JUDGE_TIMEOUT_MS=120000.5) because the timer requires an integer,
 * and a value above 2^31-1. Infinity (what "1e400" becomes) means "no limit",
 * so it takes the largest timer the API accepts; anything unparseable, zero or
 * negative is the documented default.
 */
function timerMs(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return n === Infinity ? MAX_TIMER_MS : fallback;
  if (n <= 0) return fallback;
  return Math.min(Math.floor(n), MAX_TIMER_MS);
}

/**
 * An error string safe to print: it is the hook's `lastReason` and its
 * judge-error event, so it can never carry a credential. Stored API keys have
 * been copied with an invisible or malformed byte, and Node/undici answers such
 * a header with the header value verbatim ("Headers.append: \"Bearer
 * sk-...\" is an invalid header value"); that whole key reached stderr. Also
 * redacts every key we hold, in case a provider echoes one back to us.
 */
export function safeError(error, secrets = []) {
  let text = String(error?.cause?.code || error?.message || error || "unknown error");
  // Collapse line breaks BEFORE matching. A key echoed back with a line break in
  // the middle used to be joined back into one line here, so the contiguous-form
  // match missed it and both halves reached the goal's stored failure reason.
  text = text.replace(/[\r\n]+/g, " ");
  // Invisible joiners (a soft wrap, a copy out of a padded field) sit between a
  // key's characters without being whitespace, so the loose match below would
  // step over them and reproduce the key only split by them. Drop them first.
  text = text.replace(/[\u200b-\u200f\u2060\ufeff]/g, "");
  const forms = [];
  for (const secret of secrets) {
    const value = String(secret || "");
    if (value.length < 8) continue;
    forms.push(value, `Bearer ${value}`, encodeURIComponent(value));
  }
  forms.sort((a, b) => b.length - a.length);
  for (const form of forms) {
    if (!form) continue;
    text = text.split(form).join("[redacted]");
    // A provider (or a logging wrapper) may wrap the key at any point, with a
    // space or a line break. Match it with any whitespace between its characters
    // so no fragment of a stored key can survive; short forms are left to the
    // exact pass only, to keep the pattern small.
    if (form.length >= 16) text = text.replace(loosePattern(form), "[redacted]");
  }
  text = text.replace(/[A-Za-z0-9_\-+/=]{24,}/g, (token) => (/^[0-9a-f]{24,}$/i.test(token) ? token : "[redacted]"));
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

/** A regex that matches `form` with any amount of whitespace between characters. */
function loosePattern(form) {
  const atoms = [];
  for (const char of form) atoms.push(/[\\^$.*+?()[\]{}|/]/.test(char) ? `\\${char}` : char);
  return new RegExp(atoms.join("\\s*"), "g");
}

/** The answer text, whether it is a string or an array of content blocks. */
export function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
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
 * Ask a DeepSeek row through the engine's own route policy
 * (`POST /__byok-api__/api/routed-ask`): the same account chain, cooldown table,
 * meters and hand-over a chat turn uses.
 *
 * Owner, 2026-12-14: "Why doesn't it just use the same system as
 * reversecursor/flash, that way if we make a change in 1 thing, they all get
 * the same update". This used to read the engine database, call each OpenCode
 * account itself and keep its own "recently out of quota" file: a second copy
 * of the routing that drifted (it tried four dead accounts first on every call
 * until it grew its own memory). Now there is one copy, in the engine.
 *
 * Guarded by the engine's external-API key (Flash settings). `outcomes` /
 * `allQuota` keep the hook's contract: `allQuota` is true only when the engine
 * reports that every account of the chain is cooling.
 */
export async function askDeepSeek({ prompt, model = process.env.FLASH_GOAL_DS_MODEL || "deepseek-v4.1-flash", effort = "", engine = "", judge = "deepseek" } = {}) {
  let level;
  try { level = judgeEffort(effort || process.env.FLASH_GOAL_DS_EFFORT || "", judge); }
  catch (error) { return { ok: false, error: safeError(error) }; }
  const base = engine || await engineBase();
  const key = await engineExternalKey(base);
  if (!key) {
    return { ok: false, error: "the engine's external API is off or has no key; turn it on in Flash's settings" };
  }
  const { budget } = judgeBudgetMs();
  // The engine may hold the request while every account cools; leave the
  // judge time to read the answer and exit inside the hook's own timeout.
  const holdMs = Math.max(0, budget - 5000);
  const url = `${base}/__byok-api__/api/routed-ask`;
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        prompt,
        ...(level ? { effort: level } : {}),
        hold_ms: holdMs,
      }),
      signal: AbortSignal.timeout(budget),
    });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* reported below */ }
    if (!r.ok) {
      const reason = safeError(new Error(String(body?.error || text || `HTTP ${r.status}`)), [key]);
      const allQuota = body?.all_routes_cooling === true;
      return {
        ok: false,
        error: `no OpenCode row answered (${reason})`,
        outcomes: [{ tail: "engine", status: r.status, quota: allQuota }],
        rows: 1,
        allQuota,
      };
    }
    const answer = String(body?.text || "");
    if (!answer.trim()) return { ok: false, error: "no OpenCode row answered (empty answer)", outcomes: [], rows: 1, allQuota: false };
    const tokens = Number(body?.usage?.total_tokens) || (Number(body?.usage?.input_tokens) || 0) + (Number(body?.usage?.output_tokens) || 0);
    return { ok: true, url, row: String(body?.label || body?.route || "engine"), answer, effort: level || "(provider default)", tokens };
  } catch (error) {
    return { ok: false, error: `no OpenCode row answered (${safeError(error, [key])})`, outcomes: [], rows: 1, allQuota: false };
  }
}

/** The engine's local API base, at the port the engine actually bound (engine-port.mjs). */
export async function engineBase() {
  const { engineServiceBase } = await import("./engine-port.mjs");
  return engineServiceBase();
}

/**
 * The engine's external-API key, read through the engine's control route.
 *
 * A new install has never set that API up, so no goal was ever judged there: it
 * gets a key and is switched on. It listens on this machine only. An API that is
 * off but has a key was switched off by the owner, and stays off.
 */
export async function engineExternalKey(base) {
  const url = `${base || await engineBase()}/__byok-api__/api/settings/external-api`;
  const request = async (init = {}) => {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
    return r.ok ? await r.json() : null;
  };
  try {
    let cfg = await request();
    if (cfg && !cfg.enabled && !cfg.api_key) {
      cfg = await request({
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, api_key: `flash-goal-${randomBytes(24).toString("hex")}` }),
      });
    }
    return cfg?.enabled && typeof cfg.api_key === "string" ? cfg.api_key : "";
  } catch {
    return "";
  }
}

export async function ask({ prompt, model = DEFAULT_MODEL, effort = "", url = "", targets: injected = null } = {}) {
  const token = claudeOAuthToken();
  const headers = { "content-type": "application/json", "anthropic-version": "2023-06-01" };
  if (token) headers.authorization = `Bearer ${token}`;
  const outputLimit = claudeOutputLimit(model);
  if (!outputLimit) {
    return { ok: false, error: `no published output limit for ${model} in Flash's Claude model list; run the model sync (node bridge/_sync_claude_models.mjs)` };
  }
  let level;
  try { level = judgeEffort(effort, "claude", model); }
  catch (error) { return { ok: false, error: safeError(error) }; }
  const body = JSON.stringify({
    model,
    max_tokens: outputLimit,
    ...(level ? { output_config: { effort: level } } : {}),
    // No sampling parameters: `temperature` is refused for current Claude
    // models ("`temperature` is deprecated for this model"), and a judge wants
    // the model's default anyway.
    messages: [{ role: "user", content: prompt }],
  });
  // `targets` is injectable so a proof can drive this loop against local stubs
  // without naming the live transport ports; production never passes it.
  const targets = Array.isArray(injected) && injected.length ? injected : url ? [url] : candidates();
  const { budget, row: rowCap } = judgeBudgetMs();
  const deadline = Date.now() + budget;
  const errors = [];
  for (const [index, target] of targets.entries()) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    // The DeepSeek path has always shared what is left across its rows; this
    // path did not, so a hanging first target (a stale FLASH_GOAL_API_URL, an
    // unresponsive host) spent the whole budget and the healthy transport was
    // never tried. Give each target its fair share, capped per target.
    // The last one has nobody to save time for: a high effort may need it all.
    const share = Math.max(1000, Math.floor(left / (targets.length - index)));
    const targetMs = index === targets.length - 1 ? left : Math.max(250, Math.min(rowCap, share, left));
    try {
      const r = await fetch(target, { method: "POST", headers, body, signal: AbortSignal.timeout(targetMs) });
      const text = await r.text();
      if (!r.ok) { errors.push(`${target}: HTTP ${r.status} ${safeError(new Error(text.slice(0, 160)), [token])}`); continue; }
      const answer = answerFromResponse(text);
      if (answer.trim()) return { ok: true, url: target, answer, effort: level || "(provider default)", tokens: usageFromResponse(text) };
      errors.push(`${target}: empty answer`);
    } catch (error) {
      errors.push(`${target}: ${safeError(error, [token])}`);
    }
  }
  return { ok: false, error: errors.join("; ") };
}

/** A short, single-provider probe: can this judge answer with a VERDICT? */
export async function probeJudge({ judge = "deepseek", model = "", effort = "" } = {}) {
  // The probe must ask for what the hook actually needs. It used to ask for
  // "JUDGE-OK", a plain sentence, so the probe could not tell a working judge
  // from one whose answers the hook rejects - and now that it grades the answer
  // it would fail every healthy judge. Ask for the verdict itself.
  const prompt = 'Reply with one JSON object and nothing else: {"met": true, "impossible": false, "reason": "probe"}';
  // claude goes to Flash's transport; every engine-routed judge (deepseek,
  // qwen) goes through the engine's routed-ask with its own model and effort.
  if (judge === "claude") return ask({ prompt, model: model || DEFAULT_MODEL, effort });
  const fallbackModel = judge === "qwen" ? "qwen4-35b-a3b-uncensored" : "deepseek-v4.1-flash";
  return askDeepSeek({ prompt, model: model || fallbackModel, effort, judge });
}

/** The answer text, whether the endpoint answered one JSON object or an SSE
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
        return messageText(parsed.content.filter((b) => b?.type === "text"));
      }
      // A non-streaming body whose `content` is one plain string is still an
      // answer; reading only blocks returned "" and the caller saw an empty
      // answer from a healthy endpoint.
      if (typeof parsed.content === "string") return parsed.content;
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
  const useDeepSeek = process.env.FLASH_GOAL_DS === "1" || process.argv.includes("--deepseek") || process.argv.includes("--qwen");
  const qwenFlag = process.argv.includes("--qwen");
  // A bare --qwen defaults to the local Qwen4 row; --model still overrides.
  const engineModel = arg("--model", qwenFlag ? "qwen4-35b-a3b-uncensored" : (process.env.FLASH_GOAL_DS_MODEL || "deepseek-v4.1-flash"));
  // The Qwen4 row publishes its own effort scale (low/high/xhigh). Select it
  // from the explicit flag or the qwen4 model id, so a stored qwen config can
  // never be validated against DeepSeek's low/high/max list.
  const engineJudge = qwenFlag || /^qwen4/i.test(engineModel) ? "qwen" : "deepseek";
  const result = useDeepSeek
    ? await askDeepSeek({
      prompt,
      model: engineModel,
      // The hook passes --effort; without this the stored effort was silently
      // dropped and every call used the provider default. FLASH_GOAL_DS_EFFORT
      // stays the fallback the /judge command uses.
      effort: arg("--effort", ""),
      judge: engineJudge,
    })
    : await ask({ prompt, model: arg("--model", DEFAULT_MODEL), effort: arg("--effort", ""), url: arg("--url", "") });
  if (!result.ok) {
    // Carry the structured verdict about WHY it failed across the process boundary.
    // The hook cannot inspect our objects, so it needs a machine-readable line: a
    // thrown error whose message merely mentions a 402 cannot distinguish "one
    // account is out" from "every account is out", and that distinction is what
    // decides whether a goal is paused as quota-exhausted or simply retried.
    try {
      process.stderr.write(`goal-ask verdict: ${JSON.stringify({
        ok: false,
        allQuota: result.allQuota === true,
        rows: Number(result.rows) || 0,
        outcomes: Array.isArray(result.outcomes) ? result.outcomes : [],
      })}\n`);
    } catch { /* optional */ }
    process.stderr.write(`goal-ask: ${result.error}\n`);
    // Not process.exit(): on Windows, exiting while undici is still closing the
    // keep-alive socket to the engine aborts Node in libuv
    // (`!(handle->flags & UV_HANDLE_CLOSING)`, exit 3221226505), so the hook
    // read a crash instead of exit 2. Every timer here is unref'd or settled,
    // so the process ends as soon as the socket is closed.
    process.exitCode = 2;
  } else {
    try { process.stderr.write(`goal-ask usage: ${JSON.stringify({ tokens: result.tokens || 0 })}\n`); } catch { /* optional */ }
    process.stdout.write(`${result.answer}\n`);
  }
}


