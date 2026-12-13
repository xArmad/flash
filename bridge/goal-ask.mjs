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
  const next = i >= 0 ? process.argv[i + 1] : "";
  // A flag with no value must not swallow the next flag ("--effort --model x"
  // used to read the model id as the effort and then treat the model as gone).
  return next && !String(next).startsWith("--") ? next : fallback;
}

/**
 * DeepSeek effort is low | high | max and nothing else. Anything else is refused
 * by the provider's own validator mid-call, which spent a request to learn it;
 * refuse before spending one. Empty means "the provider's default".
 */
export const EFFORTS = ["low", "high", "max"];
/** The largest delay AbortSignal.timeout() and undici accept (2^31-1 ms). */
const MAX_TIMER_MS = 2147483647;

/**
 * Rows that answered 402/429 recently are demoted so a row we just watched fail is
 * not tried before a row we have not. The memory is PERSISTED (see
 * `loadRecentQuotaFailures`): an in-process map was always empty because every judge
 * call is a fresh node, so the dead accounts were tried first on every single attempt.
 */
export function judgeEffort(value) {
  const level = String(value ?? "").trim().toLowerCase();
  if (!level) return "";
  if (!EFFORTS.includes(level)) {
    throw new Error(`effort must be one of ${EFFORTS.join(" | ")} (or empty for the provider default), got ${JSON.stringify(String(value))}`);
  }
  return level;
}

/**
 * The total wall time the judge may spend, across every row, and the most one
 * row may take. Per-row alone made the bound N rows x timeout (4 x 60 s = 240 s,
 * measured), while the hook that spawns us kills the whole judge at
 * FLASH_GOAL_JUDGE_TIMEOUT_MS (default 120 s) - so a slow morning lost the
 * verdict instead of reporting a failure. FLASH_GOAL_ROW_TIMEOUT_MS bounds a
 * single row so one dead row cannot spend the whole budget and leave the
 * healthy rows untried. The total keeps a margin for process start, the
 * response read and the exit, and applies once, across every surface.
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

/** The row's own OpenAI Chat endpoint: <base_url without trailing slash>/chat/completions. */
export function rowUrl(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, "")}/chat/completions`;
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
export async function askDeepSeek({ prompt, model = process.env.FLASH_GOAL_DS_MODEL || "deepseek-v4.1-flash", endpoint = "", effort = "", rows: injected = null } = {}) {
  let level;
  try { level = judgeEffort(effort || process.env.FLASH_GOAL_DS_EFFORT || ""); }
  catch (error) { return { ok: false, error: safeError(error) }; }
  // The /byok route collapses every OpenCode row into ONE public id (models.rs
  // dedupes "{group}/{model_id}"), so it always uses the first row - the one that
  // is rate-limited. Call each row's own key instead, exactly the way the engine
  // does: <base_url without trailing /v1>/chat/completions, Bearer <row key>,
  // and x-opencode-session. This is the same account rotation the chat gets.
  const found = injected ? { rows: injected } : await openCodeRows(model);
  const rows = found.rows;
  if (!rows.length) {
    return { ok: false, error: `no OpenCode DeepSeek rows usable: ${found.why || "none configured"}` };
  }
  const secrets = rows.map((row) => row.apiKey);
  const { budget, row: rowCap } = judgeBudgetMs();
  const deadline = Date.now() + budget;
  const tried = [];
  // Per-row outcome, so a caller can tell "one account is out of quota" from "the
  // whole provider is". A live pause reported the DeepSeek PROVIDER exhausted after
  // 43 s while two other accounts were healthy and had simply not been reached yet;
  // the owner was told nothing could work when most of it could.
  const outcomes = [];
  // Order the rows so recently-exhausted accounts are tried LAST.
  //
  // This must survive the process boundary. Every judge call is a fresh `node`, so an
  // in-memory Map started empty on every attempt and the four dead accounts were tried
  // first every single time - the live log showed exactly that: "tried hJYj=402,
  // KOzG=429, iIlY=429, Ay6O=429 of 5 accounts", with the one working account (rank 5)
  // never reached. The memory is therefore written to a small file beside the judge
  // config and read back on the next call.
  const ordered = orderRowsByHealth(rows, loadRecentQuotaFailures());
  for (const [index, row] of ordered.entries()) {
    const left = deadline - Date.now();
    if (left <= 0) break; // the whole judge is out of time; the last row owns the report
    // A fair share of what is left, so one dead row cannot spend the budget and
    // leave a healthy row untried; rowCap still bounds a single row.
    const rowsLeft = rows.length - index;
    const share = Math.max(1000, Math.floor(left / rowsLeft));
    const rowMs = Math.max(1000, Math.min(rowCap, share, left));
    let url;
    try { url = endpoint || rowUrl(row.baseUrl); }
    catch (error) { tried.push(`${row.label}: ${safeError(error, secrets)}`); continue; }
    const body = JSON.stringify({
      model: row.modelId,
      max_tokens: Number(process.env.FLASH_GOAL_MAX_TOKENS) || 1500,
      messages: [{ role: "user", content: prompt }],
      ...(level ? { reasoning_effort: level, thinking: { type: "enabled" } } : {}),
    });
    let answer = "";
    try {
      // A key copied with a stray byte makes fetch refuse the header, and the
      // refusal repeats the key. The key is never sent, so skip the row without
      // letting Node's message through.
      if (/[\r\n\0]/.test(String(row.apiKey))) throw new Error("stored key has whitespace and cannot be a header");
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${row.apiKey}`, "x-opencode-session": `flash-goal-${Date.now()}` },
        body,
        signal: AbortSignal.timeout(rowMs),
      });
      const text = await r.text();
      if (!r.ok) {
        tried.push(`${row.label}: ${r.status}${errorText(text, secrets) ? ` ${errorText(text, secrets)}` : ""}`);
        // Classify this row's failure so the caller can tell a single dead account
        // from a genuinely exhausted provider.
        outcomes.push({ tail: String(row.apiKey).slice(-4), status: r.status, quota: r.status === 402 || r.status === 429 });
        // Remember a quota refusal across CALLS, not just within this process. Every
        // judge call is a fresh node, so an in-memory map was always empty and the four
        // dead accounts were tried first on every attempt - the working account at rank
        // 5 was consistently never reached. Persisted to a tiny file beside the judge
        // config, with a short window so a recovered account returns quickly.
        if (r.status === 402 || r.status === 429) noteQuotaFailure(String(row.apiKey));
        // 401/403 means that key is unusable; 402/429 means it is out of quota.
        // Either way the next row may answer, so keep going.
        //
        // The judge uses ONLY the configured model. There is deliberately no model
        // fallback: the owner restricted opencode to deepseek-v4.1-flash (and, while
        // it is free, subq-savant-1.4), and switching to another model spends a
        // budget they did not choose. A refused model is a failure to report.
        continue;
      }
      let parsed;
      try { parsed = JSON.parse(text); } catch { tried.push(`${row.label}: HTTP ${r.status} but not JSON`); continue; }
      if (!Array.isArray(parsed?.choices)) { tried.push(`${row.label}: HTTP ${r.status} with no choices`); continue; }
      answer = messageText(parsed?.choices?.[0]?.message?.content);
      if (answer.trim()) {
        return { ok: true, url, row: row.label, answer, effort: level || "(provider default)", tokens: Number(parsed?.usage?.total_tokens) || 0 };
      }
      tried.push(`${row.label}: empty answer`);
    } catch (error) {
      tried.push(`${row.label}: ${safeError(error, secrets)}`);
    }
  }
  // Every attempted row's outcome, plus the totals the hook needs to tell
  // "every account is out" (pause, truthfully) from "some are out and the budget
  // ran out before the rest" (not a quota event - the judge simply ran out of time).
  return {
    ok: false,
    error: `no OpenCode row answered (${tried.join(", ") || "out of time"})`,
    outcomes,
    rows: rows.length,
    allQuota: rows.length > 0 && outcomes.length === rows.length && outcomes.every((o) => o.quota),
  };
}

/**
 * Order rows so a row with KNOWN headroom is tried first.
 *
 * The engine publishes per-route meters, but a meter carries only a ROUTE HASH
 * and a row carries only an account key - there is no shared identifier, so a
 * row cannot be matched to its meter. Reordering on the dead-route COUNT would
 * rotate rows blindly, which is a guess, and a guess here can put a working
 * account behind a dead one.
 *
 * What we CAN do without a guess: learn from this process's own recent calls.
 * A row that just answered 402/429 is demoted behind every row that has not
 * failed recently. That is evidence we produced ourselves, not a cross-
 * reference we invented. Within a tier the configured order is kept.
 *
 * `recentQuota` maps apiKey -> timestamp of the last quota failure. Process
 * local and best-effort: an empty map is exactly the configured order.
 */
/**
 * Where the "recently out of quota" memory lives.
 *
 * It MUST be the same directory the goal records use, or the memory is written
 * somewhere the judge never reads. Live failure: it resolved to `~/.flash` while the
 * state lived in `bridge/state`, so the ordering it recorded was never consulted.
 */
function quotaMemoryPath() {
  const goalDir = process.env.FLASH_GOAL_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "state", "goals");
  return path.join(path.dirname(goalDir), "goal-quota-memory.json");
}

/**
 * How long a quota refusal keeps an account demoted. Long enough to survive the gap
 * between turns (a real chat resumed 15 minutes after its accounts failed and the
 * 10-minute window had already expired, so the dead accounts led the queue again).
 * Still short enough that a top-up or a reset puts the account straight back.
 */
const QUOTA_MEMORY_MS = 60 * 60 * 1000;

/** The remembered failures, apiKey -> timestamp. Never throws. */
export function loadRecentQuotaFailures() {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(quotaMemoryPath(), "utf8"));
    const stale = Date.now() - QUOTA_MEMORY_MS;
    for (const [key, at] of Object.entries(raw || {})) {
      const n = Number(at);
      if (Number.isFinite(n) && n > stale) map.set(key, n);
    }
  } catch { /* no memory yet, or unreadable: the configured order is correct */ }
  return map;
}

/** Remember one account's quota refusal, across processes. Best-effort by design. */
export function noteQuotaFailure(apiKey) {
  if (!apiKey) return;
  try {
    const file = quotaMemoryPath();
    const now = Date.now();
    const stale = now - QUOTA_MEMORY_MS;
    let current = {};
    try { current = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch { /* start fresh */ }
    const next = {};
    // Drop entries outside the window so the file cannot grow and a recovered account
    // stops being demoted.
    for (const [key, at] of Object.entries(current)) {
      const n = Number(at);
      if (Number.isFinite(n) && n > stale) next[key] = n;
    }
    next[String(apiKey)] = now;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next), "utf8");
  } catch { /* a memory that cannot be written must not break a judge call */ }
}

function orderRowsByHealth(rows, recentQuota = null) {
  if (!recentQuota || recentQuota.size === 0) return rows;
  const stale = Date.now() - QUOTA_MEMORY_MS;
  const hot = (row) => {
    const at = recentQuota.get(String(row.apiKey));
    return typeof at === "number" && at > stale;
  };
  // Accounts we have never seen fail go FIRST, in their configured order; accounts we
  // just watched fail go last. That is the whole rule, and it is what stops the four
  // dead accounts from being tried ahead of the one with headroom on every call.
  return [...rows.filter((r) => !hot(r)), ...rows.filter((r) => hot(r))];
}

/** A provider's own error sentence, when it sent one, with keys removed. */
function errorText(text, secrets) {
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message || parsed?.message || "";
    return safeError(new Error(String(message)), secrets).slice(0, 120);
  } catch {
    return "";
  }
}

/**
 * Every OpenCode DeepSeek row with its own key, read once from the engine's
 * database in read-only mode (the connection is opened on the file, no copy:
 * the database is tens of gigabytes). Sorted so a row with obvious headroom is
 * tried first when route-health is readable; otherwise configured order.
 *
 * Returns { rows, why }: an empty `rows` with a `why` is a real diagnosis (no
 * file, a busy/locked database, a table the engine has not created yet) instead
 * of the old bare "no rows configured", which sent the hook down the wrong path.
 * FLASH_BYOK_DB overrides the path for proofs, so no real engine file is opened.
 */
export async function openCodeRows(model = "deepseek-v4.1-flash") {
  const rows = [];
  const db = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
  if (!fs.existsSync(db)) return { rows, why: `engine database not found at ${db}` };
  let s;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    // `timeout` is sqlite's busy timeout: a live engine holding the WAL used to
    // surface as SQLITE_BUSY and read as "no rows configured".
    s = new DatabaseSync(db, { readOnly: true, timeout: 5000 });
    const found = s
      .prepare("select display_name, model_id, api_key, base_url from model_configs where model_id like ? and base_url like '%opencode%' order by sort_order")
      .all(`%${model.replace(/^.*\//, "")}%`);
    const seen = new Set();
    for (const r of found) {
      const key = String(r.api_key || "");
      if (!key || seen.has(key)) continue; // the same account appears twice
      seen.add(key);
      rows.push({ label: String(r.display_name || "OpenCode"), modelId: String(r.model_id), apiKey: key, baseUrl: String(r.base_url) });
    }
  } catch (error) {
    return { rows, why: `engine database unreadable: ${safeError(error, []).slice(0, 120)}` };
  } finally {
    try { s?.close(); } catch { /* already closed */ }
  }
  if (!rows.length) return { rows, why: `no OpenCode rows match ${model} in the engine database` };
  return { rows };
}

/**
 * The DeepSeek rows with headroom, healthiest first, as public model ids the
 * /byok route accepts. Reads the engine's own route-health meters; a row at its
 * monthly limit is skipped, a row with a balance problem is skipped.
 */
export async function healthyRows(base = "http://127.0.0.1:55613") {
  try {
    const r = await fetch(`${base}/__byok-api__/api/route-health`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return [];
    const j = await r.json();
    const meters = Array.isArray(j.meters) ? j.meters : [];
    const rows = meters
      .filter((m) => m?.route && /^[0-9a-f]{16}$/.test(m.route))
      .map((m) => {
        const monthly = (m.windows || []).find((w) => w.name === "monthly");
        const blocked = m.available === false || (monthly && monthly.status === "rate-limited") || (monthly && monthly.percent >= 100);
        const pct = monthly ? Number(monthly.percent) : Number(m.tightest_percent ?? 100);
        return { route: m.route, blocked, pct: Number.isFinite(pct) ? pct : 100 };
      })
      .filter((row) => !row.blocked && row.pct < 100)
      .sort((a, b) => a.pct - b.pct);
    return rows.map((row) => ({ publicId: `OpenCode/deepseek-v4.1-flash`, route: row.route, pct: row.pct, why: `row ${row.route} at ${row.pct}%` }));
  } catch {
    return [];
  }
}

/** The engine's external-API key, read through the engine's control route. */
export async function engineExternalKey() {
  const port = Number(process.env.FLASH_GOAL_DS_PORT) || 55613;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/settings/external-api`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return "";
    const cfg = await r.json();
    return cfg?.enabled && typeof cfg.api_key === "string" ? cfg.api_key : "";
  } catch {
    return "";
  }
}

export async function ask({ prompt, model = DEFAULT_MODEL, url = "", targets: injected = null } = {}) {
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
    const share = Math.max(1000, Math.floor(left / (targets.length - index)));
    const targetMs = Math.max(250, Math.min(rowCap, share, left));
    try {
      const r = await fetch(target, { method: "POST", headers, body, signal: AbortSignal.timeout(targetMs) });
      const text = await r.text();
      if (!r.ok) { errors.push(`${target}: HTTP ${r.status} ${safeError(new Error(text.slice(0, 160)), [token])}`); continue; }
      const answer = answerFromResponse(text);
      if (answer.trim()) return { ok: true, url: target, answer, tokens: usageFromResponse(text) };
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
  return judge === "deepseek"
    ? askDeepSeek({ prompt, model: model || "deepseek-v4.1-flash", effort })
    : ask({ prompt, model: model || DEFAULT_MODEL });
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
  const useDeepSeek = process.env.FLASH_GOAL_DS === "1" || process.argv.includes("--deepseek");
  const result = useDeepSeek
    ? await askDeepSeek({
      prompt,
      model: arg("--model", process.env.FLASH_GOAL_DS_MODEL || "deepseek-v4.1-flash"),
      endpoint: arg("--url", ""),
      // The hook passes --effort; without this the stored effort was silently
      // dropped and every call used the provider default. FLASH_GOAL_DS_EFFORT
      // stays the fallback the /judge command uses.
      effort: arg("--effort", ""),
    })
    : await ask({ prompt, model: arg("--model", DEFAULT_MODEL), url: arg("--url", "") });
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
    process.exit(2);
  }
  try { process.stderr.write(`goal-ask usage: ${JSON.stringify({ tokens: result.tokens || 0 })}\n`); } catch { /* optional */ }
  process.stdout.write(`${result.answer}\n`);
}


