/**
 * The local Qwen4 row: Qwen4-35B-A3B uncensored (STQ 2.25 bpw) served by
 * Basalt on this PC at http://127.0.0.1:8081/v1.
 *
 * Owner 2026-12-21: "add it to flash and do not lie about its context window or
 * efforts so put the real options there, and for the dynamic context mode, just
 * name it dynamic inside of the context window options and then put real
 * context windows as options in case i want to put a cap on it instead of
 * making it dynamic". Facts are read from the server itself, never typed from
 * memory (measured 2026-12-21 against the running Basalt server):
 *   GET /v1/models: id `qwen4-35b-a3b-uncensored`, context_length 1048576,
 *     reasoning.supported_efforts ["xhigh","high","low","none"],
 *     reasoning.default_effort "xhigh".
 *   GET /v1/status: context.native 1048576, context.elastic_kv_ceiling ~601088
 *     (the real ceiling with the desktop running: it is sized to free VRAM at
 *     load, so it moves).
 *
 * The Context menu (engine: `tuning::context_options`) is the row's own
 * `context_options_json`: first "dynamic" (no cap - the local server's elastic
 * KV sizes the window to the VRAM free at load), then real fixed caps
 * ascending (64K, 128K, 256K, 512K, 1M - the powers of two up to the native
 * window).
 *
 * The Effort menu is the server's `reasoning.supported_efforts` verbatim (the
 * Qwen4 template's real levels: none, low, high, xhigh), listed ascending;
 * the server's default (xhigh) stays the default. Nothing else is offered.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const QWEN4_HOST = process.env.QWEN4_HOST || "127.0.0.1";
export const QWEN4_PORT = Number(process.env.QWEN4_PORT || 8081);
export const QWEN4_BASE_URL = `http://${QWEN4_HOST}:${QWEN4_PORT}/v1`;
export const QWEN4_STATUS_URL = `http://${QWEN4_HOST}:${QWEN4_PORT}/v1/status`;
export const QWEN4_MODEL_ID = "qwen4-35b-a3b-uncensored";
export const QWEN4_DISPLAY = "Qwen4 35B A3B Uncensored";
export const QWEN4_GROUP = "Local";
/** Picker order: after SubQ (16). */
export const QWEN4_ORDER = 17;
/** The local server ignores the key; the engine requires a non-empty one. */
export const QWEN4_API_KEY = "local";
export const QWEN4_ENDPOINT = "/v1/chat/completions";
/** The fixed caps offered beside Dynamic: powers of two up to the native window, smallest first (picker order). */
export const QWEN4_CAPS = [65_536, 131_072, 262_144, 524_288, 1_048_576];

/** Ascending effort order for the picker (None -> Low -> High -> xHigh); unknown names keep their order at the end. */
const EFFORT_RANK = { off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
export function sortEffortsAscending(efforts) {
  return efforts
    .map((name, index) => ({ name, index, rank: EFFORT_RANK[String(name).trim().toLowerCase()] ?? 99 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.name);
}

const ENGINE_DB = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");

/** The request URL the engine resolves for this row (base /v1 + endpoint). */
export function requestUrl() {
  return `${QWEN4_BASE_URL}/chat/completions`;
}

/** configuration.rs model_hash for an OpenAI row with a `/v1` base. */
export function qwen4RowHash(key = QWEN4_API_KEY, displayName = QWEN4_DISPLAY) {
  const parts = [requestUrl(), QWEN4_MODEL_ID, key, displayName, QWEN4_ENDPOINT];
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/** Standard power-of-two cap label: 64K, 128K, 256K, 512K, 1M. */
export function capLabel(tokens) {
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
  if (tokens >= 1_024 && tokens % 1_024 === 0) return `${tokens / 1_024}K`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

/**
 * The Context menu: Dynamic (no cap) first, then the real fixed caps, smallest
 * first (64K, 128K, 256K, 512K, 1M), never above the model's native window.
 * `native` is the server's published `context_length`.
 */
export function contextOptions(native) {
  const n = Number(native) > 0 ? Number(native) : 0;
  const out = [{ value: "dynamic", label: "Dynamic" }];
  for (const cap of QWEN4_CAPS) {
    if (cap > 0 && (n === 0 || cap <= n)) out.push({ value: String(cap), label: capLabel(cap) });
  }
  return out;
}

/**
 * `{ok, entry, why}` from the Basalt `/v1/models` list; never throws.
 * entry: { id, context, efforts, defaultEffort }.
 */
export function parseQwen4Models(body) {
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const m = list.find((x) => x?.id === QWEN4_MODEL_ID);
  if (!m) return { ok: false, entry: null, why: `${QWEN4_MODEL_ID} is not listed` };
  const efforts = sortEffortsAscending((m.reasoning?.supported_efforts || []).filter((s) => typeof s === "string" && s.trim()));
  if (!efforts.length) return { ok: false, entry: null, why: "the server published no reasoning efforts" };
  const context = Number(m.context_length || m.meta?.n_ctx) || null;
  if (!context) return { ok: false, entry: null, why: "the server published no context_length" };
  const defaultEffort = String(m.reasoning?.default_effort || "").trim();
  return { ok: true, entry: { id: m.id, context, efforts, defaultEffort }, why: "" };
}

export async function fetchQwen4Entry({ timeoutMs = 4000, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`http://${QWEN4_HOST}:${QWEN4_PORT}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, entry: null, why: `models answered HTTP ${r.status}` };
    const parsed = parseQwen4Models(await r.json());
    if (!parsed.ok) return parsed;
    return parsed;
  } catch (error) {
    return { ok: false, entry: null, why: `server unreachable: ${String(error?.message || error).slice(0, 100)}` };
  }
}

/** The live elastic KV ceiling from `/v1/status` (the real dynamic ceiling now), or null. */
export async function fetchQwen4Ceiling({ timeoutMs = 4000, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(QWEN4_STATUS_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const body = await r.json();
    const ceiling = Number(body?.context?.elastic_kv_ceiling);
    return Number.isFinite(ceiling) && ceiling > 0 ? ceiling : null;
  } catch {
    return null;
  }
}

/** The row's tooltip: only what the server published, and the dynamic ceiling read now. */
export function qwen4Tooltip({ context, efforts, defaultEffort, ceiling }) {
  const effortLine = efforts.join(", ");
  const dyn = ceiling ? ` (elastic KV ceiling right now: ${ceiling.toLocaleString("en-US")} tokens, sized to free VRAM at load)` : " (elastic KV: sized to free VRAM at load)";
  return [
    `Local Qwen4-35B-A3B uncensored (orcarouter abliterated, STQ 2.25 bpw) served by Basalt on this PC at ${QWEN4_BASE_URL}.`,
    `Context: native ${Number(context).toLocaleString("en-US")} tokens. Dynamic (no cap)${dyn}; or a fixed cap.`,
    `Effort: ${effortLine} (default ${defaultEffort || efforts[0]}).`,
  ].join(" ");
}

/**
 * Make the engine store hold exactly one Qwen4 row, matched by model id.
 * `entry` is `parseQwen4Models`'s entry (`{context, efforts, defaultEffort}`);
 * a missing/unusable entry keeps the row as it is (a down server never edits
 * or hides it). Returns {action: "added"|"updated"|"kept"|"hidden", hash}.
 */
export function reconcileQwen4Row(db, { entry = null, ceiling = null, now = Date.now() } = {}) {
  const hasColumn = db.prepare("PRAGMA table_info(model_configs)").all().some((c) => c.name === "context_options_json");
  if (!hasColumn) return { action: "kept", hash: null, skipped: "no context_options_json column yet (engine update pending)" };
  const rows = db.prepare("select model_hash, display_name, tooltip_data, context_window_tokens, sort_order, group_name, reasoning_levels_json, context_options_json, openai_endpoint from model_configs where model_id = ? order by hidden, sort_order").all(QWEN4_MODEL_ID);
  const have = rows[0] || null;
  if (!entry) return { action: "kept", hash: have?.model_hash || null };

  const display = QWEN4_DISPLAY;
  const efforts = sortEffortsAscending(entry.efforts || []);
  const options = contextOptions(entry.context);
  const optionsDoc = JSON.stringify(options);
  const levelsDoc = JSON.stringify({ levels: efforts, default: entry.defaultEffort || efforts[0] });
  const defaultEffort = efforts.includes(entry.defaultEffort) ? entry.defaultEffort : efforts[0];
  const tooltip = qwen4Tooltip({ ...entry, efforts, defaultEffort, ceiling });
  const contextNative = Number(entry.context);

  if (!have) {
    const hash = qwen4RowHash();
    db.prepare(`insert into model_configs (
      model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
      model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
      custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
      context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
      thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json, context_options_json
    ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, ?, ?, 0, '{}', 0, '{}', 0, '{}', ?, null, null, null, null, ?, ?, ?, 0, ?, ?)`)
      .run(hash, QWEN4_ORDER, display, QWEN4_BASE_URL, QWEN4_API_KEY, tooltip, QWEN4_MODEL_ID, defaultEffort, QWEN4_ENDPOINT,
        contextNative, now, now, QWEN4_GROUP, levelsDoc, optionsDoc);
    return { action: "added", hash };
  }

  const stale = have.display_name !== display
    || have.tooltip_data !== tooltip
    || (have.context_window_tokens ?? null) !== contextNative
    || have.sort_order !== QWEN4_ORDER
    || have.group_name !== QWEN4_GROUP
    || have.openai_endpoint !== QWEN4_ENDPOINT
    || (have.reasoning_levels_json ?? null) !== levelsDoc
    || (have.context_options_json ?? null) !== optionsDoc;
  if (!stale) return { action: "kept", hash: have.model_hash };
  db.prepare(`update model_configs set display_name = ?, tooltip_data = ?, context_window_tokens = ?, sort_order = ?,
    group_name = ?, reasoning_effort = ?, openai_endpoint = ?, reasoning_levels_json = ?, context_options_json = ?, updated_at_ms = ? where model_hash = ?`)
    .run(display, tooltip, contextNative, QWEN4_ORDER, QWEN4_GROUP, defaultEffort, QWEN4_ENDPOINT, levelsDoc, optionsDoc, now, have.model_hash);
  return { action: "updated", hash: have.model_hash };
}

/**
 * Open the engine store, read the local server's published facts and the live
 * elastic ceiling, and reconcile the row. A server that is down (or a store not
 * created yet) leaves the row alone.
 */
export async function syncQwen4Row({ dbPath = ENGINE_DB, log = () => {}, fetchImpl = fetch, now = Date.now() } = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet" };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const listed = await fetchQwen4Entry({ fetchImpl });
    if (!listed.ok) {
      log(`qwen4 rows: ${listed.why} (row kept as it is)`);
      return { ok: true, action: "kept", entry: null, reason: listed.why };
    }
    const ceiling = await fetchQwen4Ceiling({ fetchImpl });
    const result = reconcileQwen4Row(db, { entry: listed.entry, ceiling, now });
    if (result.action !== "kept") log(`qwen4 row: ${result.action} ${result.hash}`);
    return { ok: true, ...result, entry: listed.entry, ceiling };
  } finally {
    db.close();
  }
}

// `node bridge/qwen4-rows.mjs` adds or refreshes the row from the running server.
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) {
  const result = await syncQwen4Row({ log: (line) => console.log(line) });
  console.log(JSON.stringify(result));
}
