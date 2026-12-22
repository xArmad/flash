/**
 * The local Muse-Glimmer row: Muse-Glimmer-1.5-30B Unbound (uncensored,
 * nokeepai fine-tune, STQ 2.50 bpw) served by Basalt on this PC at
 * http://127.0.0.1:8082/v1 (start-museglimmer.ps1).
 *
 * Owner 2026-12-22: "Put it in flash, do not fake effort levels or context
 * sizes". Facts are read from the server itself, never typed from memory:
 *   GET /v1/models: id `museglimmer-30b-uncensored`, context_length = the
 *     window the server was launched with (`--max-context`), reasoning.
 *     supported_efforts = the tiers its template really takes, default_effort.
 *   GET /v1/status: context.native = that same fixed window; there is NO
 *     elastic KV on this server (context.elastic_kv_ceiling is null), so the
 *     Context menu has no "Dynamic" choice: the server cannot grow or shrink
 *     its KV to free VRAM. What it offers is the fixed window it runs with
 *     (the default) and real smaller caps (the engine trims to them), listed
 *     ascending (16K, 32K, 64K, 128K) like the Effort menu. The default is the
 *     largest (served) window, which is NOT the first entry of an ascending
 *     menu, so context_options_json is the object form
 *     `{"default":"131072","options":[...]}` (owner: "The context window
 *     order is flipped").
 *
 * The Effort menu is the server's `reasoning.supported_efforts` verbatim
 * (listed ascending, the server's default kept), nothing else.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const MUSE_HOST = process.env.MUSEGLIMMER_HOST || "127.0.0.1";
export const MUSE_PORT = Number(process.env.MUSEGLIMMER_PORT || 8082);
export const MUSE_BASE_URL = `http://${MUSE_HOST}:${MUSE_PORT}/v1`;
export const MUSE_STATUS_URL = `http://${MUSE_HOST}:${MUSE_PORT}/v1/status`;
export const MUSE_MODEL_ID = "museglimmer-30b-uncensored";
export const MUSE_DISPLAY = "Muse-Glimmer 1.5 30B Uncensored";
export const MUSE_GROUP = "Local";
/** Picker order: after Qwen4 (17). */
export const MUSE_ORDER = 18;
/** The local server ignores the key; the engine requires a non-empty one. */
export const MUSE_API_KEY = "local";
export const MUSE_ENDPOINT = "/v1/chat/completions";
/** Smaller real caps offered below the served window (powers of two, ascending like the Effort menu). */
export const MUSE_CAPS = [16_384, 32_768, 65_536];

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
  return `${MUSE_BASE_URL}/chat/completions`;
}

/** configuration.rs model_hash for an OpenAI row with a `/v1` base. */
export function museRowHash(key = MUSE_API_KEY, displayName = MUSE_DISPLAY) {
  const parts = [requestUrl(), MUSE_MODEL_ID, key, displayName, MUSE_ENDPOINT];
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/** Standard power-of-two cap label: 16K, 32K, 64K, 128K. */
export function capLabel(tokens) {
  if (tokens >= 1_048_576 && tokens % 1_048_576 === 0) return `${tokens / 1_048_576}M`;
  if (tokens >= 1_024 && tokens % 1_024 === 0) return `${tokens / 1_024}K`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

/**
 * The Context menu for a fixed-window server, ascending (smallest cap first,
 * the served window last) like the Effort menu: no "Dynamic" (the server has
 * no elastic KV), the real smaller caps (the engine's trim budget) and the
 * served window itself. Never a size above the served window.
 *
 * The served window is the default, which is NOT the first entry when the menu
 * reads ascending; the stored document therefore carries it explicitly:
 * `{default: "<window>", options: [...]}` (the engine reads a named default
 * anywhere in the list; a bare array keeps first = default for older rows).
 * `native` is the server's published `context_length`.
 */
export function contextOptions(native) {
  const n = Number(native) > 0 ? Number(native) : 0;
  if (!n) return [];
  const values = [...new Set([...MUSE_CAPS.filter((cap) => cap > 0 && cap < n), n])].sort((a, b) => a - b);
  return values.map((tokens) => ({ value: String(tokens), label: capLabel(tokens) }));
}

/** The `context_options_json` document for `native`: options ascending, the served window the named default. */
export function contextOptionsDocument(native) {
  const options = contextOptions(native);
  if (!options.length) return null;
  return JSON.stringify({ default: String(Number(native)), options });
}

/**
 * `{ok, entry, why}` from the Basalt `/v1/models` list; never throws.
 * entry: { id, context, efforts, defaultEffort }.
 */
export function parseMuseModels(body) {
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  const m = list.find((x) => x?.id === MUSE_MODEL_ID);
  if (!m) return { ok: false, entry: null, why: `${MUSE_MODEL_ID} is not listed` };
  const efforts = sortEffortsAscending((m.reasoning?.supported_efforts || []).filter((s) => typeof s === "string" && s.trim()));
  if (!efforts.length) return { ok: false, entry: null, why: "the server published no reasoning efforts" };
  const context = Number(m.context_length || m.meta?.n_ctx) || null;
  if (!context) return { ok: false, entry: null, why: "the server published no context_length" };
  const defaultEffort = String(m.reasoning?.default_effort || "").trim();
  return { ok: true, entry: { id: m.id, context, efforts, defaultEffort }, why: "" };
}

export async function fetchMuseEntry({ timeoutMs = 4000, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`http://${MUSE_HOST}:${MUSE_PORT}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, entry: null, why: `models answered HTTP ${r.status}` };
    return parseMuseModels(await r.json());
  } catch (error) {
    return { ok: false, entry: null, why: `server unreachable: ${String(error?.message || error).slice(0, 100)}` };
  }
}

/** The server's own elastic KV ceiling from `/v1/status`; null when the server has none (the Muse server). */
export async function fetchMuseCeiling({ timeoutMs = 4000, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(MUSE_STATUS_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const body = await r.json();
    const ceiling = Number(body?.context?.elastic_kv_ceiling);
    return Number.isFinite(ceiling) && ceiling > 0 ? ceiling : null;
  } catch {
    return null;
  }
}

/** The row's tooltip: only what the server published. */
export function museTooltip({ context, efforts, defaultEffort, ceiling }) {
  const effortLine = efforts.join(", ");
  const ctx = `Context: served window ${Number(context).toLocaleString("en-US")} tokens (the fixed window this server runs; no elastic KV` +
    `${ceiling ? `, live ceiling ${ceiling.toLocaleString("en-US")}` : ""}); smaller caps offered for a lower trim budget.`;
  return [
    `Local Muse-Glimmer-1.5-30B Unbound (uncensored, STQ 2.50 bpw) served by Basalt on this PC at ${MUSE_BASE_URL}.`,
    ctx,
    `Effort: ${effortLine} (default ${defaultEffort || efforts[0]}).`,
  ].join(" ");
}

/**
 * Make the engine store hold exactly one Muse-Glimmer row, matched by model
 * id. `entry` is `parseMuseModels`'s entry; a missing/unusable entry keeps the
 * row as it is (a down server never edits or hides it). Returns
 * {action: "added"|"updated"|"kept", hash}.
 */
export function reconcileMuseRow(db, { entry = null, ceiling = null, now = Date.now() } = {}) {
  const hasColumn = db.prepare("PRAGMA table_info(model_configs)").all().some((c) => c.name === "context_options_json");
  if (!hasColumn) return { action: "kept", hash: null, skipped: "no context_options_json column yet (engine update pending)" };
  const rows = db.prepare("select model_hash, display_name, tooltip_data, context_window_tokens, sort_order, group_name, reasoning_levels_json, context_options_json, openai_endpoint from model_configs where model_id = ? order by hidden, sort_order").all(MUSE_MODEL_ID);
  const have = rows[0] || null;
  if (!entry) return { action: "kept", hash: have?.model_hash || null };

  const display = MUSE_DISPLAY;
  const efforts = sortEffortsAscending(entry.efforts || []);
  const optionsDoc = contextOptionsDocument(entry.context);
  const levelsDoc = JSON.stringify({ levels: efforts, default: entry.defaultEffort || efforts[0] });
  const defaultEffort = efforts.includes(entry.defaultEffort) ? entry.defaultEffort : efforts[0];
  const tooltip = museTooltip({ ...entry, efforts, defaultEffort, ceiling });
  const contextNative = Number(entry.context);

  if (!have) {
    const hash = museRowHash();
    db.prepare(`insert into model_configs (
      model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
      model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
      custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
      context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
      thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json, context_options_json
    ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, ?, ?, 0, '{}', 0, '{}', 0, '{}', ?, null, null, null, null, ?, ?, ?, 0, ?, ?)`)
      .run(hash, MUSE_ORDER, display, MUSE_BASE_URL, MUSE_API_KEY, tooltip, MUSE_MODEL_ID, defaultEffort, MUSE_ENDPOINT,
        contextNative, now, now, MUSE_GROUP, levelsDoc, optionsDoc);
    return { action: "added", hash };
  }

  const stale = have.display_name !== display
    || have.tooltip_data !== tooltip
    || (have.context_window_tokens ?? null) !== contextNative
    || have.sort_order !== MUSE_ORDER
    || have.group_name !== MUSE_GROUP
    || have.openai_endpoint !== MUSE_ENDPOINT
    || (have.reasoning_levels_json ?? null) !== levelsDoc
    || (have.context_options_json ?? null) !== optionsDoc;
  if (!stale) return { action: "kept", hash: have.model_hash };
  db.prepare(`update model_configs set display_name = ?, tooltip_data = ?, context_window_tokens = ?, sort_order = ?,
    group_name = ?, reasoning_effort = ?, openai_endpoint = ?, reasoning_levels_json = ?, context_options_json = ?, updated_at_ms = ? where model_hash = ?`)
    .run(display, tooltip, contextNative, MUSE_ORDER, MUSE_GROUP, defaultEffort, MUSE_ENDPOINT, levelsDoc, optionsDoc, now, have.model_hash);
  return { action: "updated", hash: have.model_hash };
}

/**
 * Open the engine store, read the local server's published facts, and
 * reconcile the row. A server that is down leaves the row alone.
 */
export async function syncMuseRow({ dbPath = ENGINE_DB, log = () => {}, fetchImpl = fetch, now = Date.now() } = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet" };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const listed = await fetchMuseEntry({ fetchImpl });
    if (!listed.ok) {
      log(`museglimmer rows: ${listed.why} (row kept as it is)`);
      return { ok: true, action: "kept", entry: null, reason: listed.why };
    }
    const ceiling = await fetchMuseCeiling({ fetchImpl });
    const result = reconcileMuseRow(db, { entry: listed.entry, ceiling, now });
    if (result.action !== "kept") log(`museglimmer row: ${result.action} ${result.hash}`);
    return { ok: true, ...result, entry: listed.entry, ceiling };
  } finally {
    db.close();
  }
}

// `node bridge/museglimmer-rows.mjs` adds or refreshes the row from the running server.
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) {
  const result = await syncMuseRow({ log: (line) => console.log(line) });
  console.log(JSON.stringify(result));
}
