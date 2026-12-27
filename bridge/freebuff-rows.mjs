/**
 * Freebuff engine rows: one model_configs row per open model in Freebuff's own
 * catalog (GET /api/v1/freebuff/models). Every fact comes from that catalog:
 *
 *   display_name           row.displayName
 *   context_window_tokens  row.contextWindow (null when the catalog publishes none)
 *   reasoning_levels_json  row.efforts + row.defaultEffort, only when published
 *   reasoning_effort       row.defaultEffort (the level the transport sends when
 *                          none is picked), null when the model offers none
 *   model_id               row.key (stable across handle/name changes)
 *   base_url               http://127.0.0.1:<FLASH_FREEBUFF_PORT|8773>
 *   api_key                local-freebuff
 *   group_name             Freebuff
 *
 * Only free, open models get a row: access === "open" and not premium (paid).
 * Locked or paid rows get no visible row; rows that leave the catalog, become
 * locked or become paid are hidden, never deleted. Nothing is typed here.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { levelsJson } from "./claude-models.mjs";
import * as fb from "./freebuff-accounts.mjs";

const PORT = Number(process.env.FLASH_FREEBUFF_PORT) || 8773;
export const FREEBUFF_BASE_URL = `http://127.0.0.1:${PORT}`;
export const FREEBUFF_ENDPOINT = "/v1/chat/completions";
export const FREEBUFF_API_KEY = "local-freebuff";
export const FREEBUFF_GROUP = "Freebuff";
/** Picker order: after the Google rows (58) and before the hidden retired rows. */
export const FREEBUFF_ORDER_BASE = 60;
export const ENGINE_DB = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");

/** The engine's request URL for an OpenAI row (configuration.rs append_standard_endpoint). */
export function requestUrl(baseUrl = FREEBUFF_BASE_URL, endpoint = FREEBUFF_ENDPOINT) {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, "");
  const tail = /\/v\d+$/.test(basePath) ? endpoint.replace(/^\/v1/, "") : endpoint;
  url.pathname = `${basePath}${tail}`;
  return url.toString();
}

/** configuration.rs model_hash for an OpenAI row: sha256 of url/model/key/name/endpoint, first 8 bytes. */
export function freebuffRowHash(modelId, displayName, key = FREEBUFF_API_KEY) {
  const parts = [requestUrl(), modelId, key, displayName, FREEBUFF_ENDPOINT];
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/** Only what the catalog said about this model, never an invented window or effort. */
export function freebuffTooltip(row, efforts, defaultEffort, context) {
  const bits = [`Freebuff: ${String(row.displayName || row.key)}${row.tagline ? ` — ${row.tagline}` : ""}.`];
  bits.push("Freebuff free model.");
  if (efforts.length) bits.push(`Efforts: ${efforts.join(", ")} (default ${defaultEffort || efforts[0]}).`);
  else bits.push("Freebuff publishes no effort choice for this model.");
  if (context) bits.push(`Context window: ${Number(context).toLocaleString("en-US")} tokens.`);
  else bits.push("Freebuff publishes no context window for this model.");
  bits.push("Routed to Freebuff Desktop's own backend by the loopback transport on 127.0.0.1.");
  return bits.join(" ");
}

/** Free, open models are the rows the engine store should hold; paid (premium) and locked rows never. */
export function isFreeOpenRow(row) {
  return Boolean(row) && row.access === "open" && row.premium !== true;
}

/** The catalog's free, open rows -> the rows the engine store should hold. */
export function desiredFreebuffRows(catalogRows) {
  const rows = (Array.isArray(catalogRows) ? catalogRows : [])
    .filter((row) => row && typeof row.key === "string" && row.key && isFreeOpenRow(row));
  rows.sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) || String(a.key).localeCompare(String(b.key)));
  return rows.map((row, index) => {
    const efforts = Array.isArray(row.efforts) ? row.efforts.filter((value) => typeof value === "string" && value) : [];
    const defaultEffort = efforts.includes(row.defaultEffort) ? row.defaultEffort : efforts[0] || null;
    const windowTokens = Number(row.contextWindow);
    const context = Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : null;
    const displayName = String(row.displayName || row.key);
    return {
      modelId: row.key,
      displayName,
      handle: String(row.handle || ""),
      context,
      efforts,
      defaultEffort,
      levels: levelsJson(efforts, defaultEffort),
      tooltip: freebuffTooltip(row, efforts, defaultEffort, context),
      order: FREEBUFF_ORDER_BASE + index,
      hash: freebuffRowHash(row.key, displayName),
    };
  });
}

/**
 * Make the engine store's Freebuff rows match `rows` (desiredFreebuffRows).
 * Matched by model_id, so a rename or handle change keeps the row hash and an
 * open chat's model. Rows no longer desired are hidden, never deleted.
 */
export function reconcileFreebuffRows(db, { rows, now = Date.now() } = {}) {
  const columns = new Set(db.prepare("PRAGMA table_info(model_configs)").all().map((column) => column.name));
  if (!columns.has("reasoning_levels_json")) {
    return { added: [], updated: [], hidden: [], shown: [], kept: [], renamed: [], skipped: "no reasoning_levels_json column yet (engine update pending)" };
  }
  const hasContextOptions = columns.has("context_options_json");
  const existing = db
    .prepare(`select model_hash, model_id, api_key, hidden, sort_order, display_name, tooltip_data, context_window_tokens, group_name,
      reasoning_levels_json, reasoning_effort, openai_endpoint from model_configs where base_url = ? order by hidden, sort_order`)
    .all(FREEBUFF_BASE_URL);
  const byModel = new Map();
  for (const row of existing) {
    const seen = byModel.get(row.model_id);
    if (!seen || (seen.hidden && !row.hidden)) byModel.set(row.model_id, row);
  }
  const insert = db.prepare(
    hasContextOptions
      ? `insert into model_configs (
          model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
          model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
          custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
          context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
          thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json, context_options_json
        ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, ?, ?, 0, '{}', 0, '{}', 0, '{}', ?, null, null, null, null, ?, ?, ?, 0, ?, null)`
      : `insert into model_configs (
          model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
          model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
          custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
          context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
          thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json
        ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, ?, ?, 0, '{}', 0, '{}', 0, '{}', ?, null, null, null, null, ?, ?, ?, 0, ?)`,
  );
  const settle = db.prepare(`update model_configs set hidden = 0, sort_order = ?, display_name = ?, tooltip_data = ?, context_window_tokens = ?,
    group_name = ?, reasoning_effort = ?, openai_endpoint = ?, reasoning_levels_json = ?, base_url = ?, api_key = ?, updated_at_ms = ? where model_hash = ?`);
  const hide = db.prepare("update model_configs set hidden = 1, updated_at_ms = ? where model_hash = ?");
  const out = { added: [], updated: [], hidden: [], shown: [], kept: [], renamed: [] };
  const kept = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const have = byModel.get(row.modelId);
    if (!have) {
      const hash = row.hash || freebuffRowHash(row.modelId, row.displayName);
      insert.run(hash, row.order, row.displayName, FREEBUFF_BASE_URL, FREEBUFF_API_KEY, row.tooltip, row.modelId, row.defaultEffort, FREEBUFF_ENDPOINT, row.context, now, now, FREEBUFF_GROUP, row.levels);
      kept.add(hash);
      out.added.push(hash);
      continue;
    }
    kept.add(have.model_hash);
    const stale = have.display_name !== row.displayName
      || have.tooltip_data !== row.tooltip
      || (have.context_window_tokens ?? null) !== row.context
      || have.group_name !== FREEBUFF_GROUP
      || have.sort_order !== row.order
      || (have.reasoning_effort ?? null) !== (row.defaultEffort ?? null)
      || have.openai_endpoint !== FREEBUFF_ENDPOINT
      || (have.reasoning_levels_json ?? null) !== (row.levels ?? null)
      || have.api_key !== FREEBUFF_API_KEY
      || Boolean(have.hidden);
    if (!stale) {
      out.kept.push(have.model_hash);
      continue;
    }
    settle.run(row.order, row.displayName, row.tooltip, row.context, FREEBUFF_GROUP, row.defaultEffort, FREEBUFF_ENDPOINT, row.levels, FREEBUFF_BASE_URL, FREEBUFF_API_KEY, now, have.model_hash);
    if (have.hidden) out.shown.push(have.model_hash);
    if (have.display_name !== row.displayName) out.renamed.push(have.model_hash);
    out.updated.push(have.model_hash);
  }
  for (const row of existing) {
    if (kept.has(row.model_hash) || row.hidden) continue;
    hide.run(now, row.model_hash);
    out.hidden.push(row.model_hash);
  }
  return out;
}

/** Read Freebuff's catalog and reconcile the engine rows. A failed read keeps the rows as they are. */
export async function syncFreebuffRows({
  dbPath = ENGINE_DB,
  log = () => {},
  catalog = null,
  now = Date.now(),
  // A panel refresh re-reads Freebuff's catalog even when a cached copy exists.
  forceCatalog = false,
  fetchCatalog = fb.getCatalog,
  hasVault = fb.hasFreebuffVault,
} = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet" };
  let cat = catalog;
  if (!cat || forceCatalog) {
    if (!hasVault()) return { ok: false, skipped: "no Freebuff Desktop sign-in", rows: 0 };
    try {
      cat = await fetchCatalog({ force: forceCatalog });
    } catch (error) {
      const reason = fb.redactFreebuff(String(error?.message || error)).slice(0, 200);
      log(`freebuff rows: ${reason} (rows kept as they are)`);
      return { ok: false, reason, rows: 0 };
    }
  }
  const desired = desiredFreebuffRows(cat?.rows);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const result = reconcileFreebuffRows(db, { rows: desired, now });
    if (result.added.length || result.updated.length || result.hidden.length || result.shown.length || result.renamed.length) {
      log(`freebuff rows: +${result.added.length} updated ${result.updated.length} shown ${result.shown.length} hidden ${result.hidden.length} kept ${result.kept.length}`);
    }
    return { ok: true, ...result, rows: desired.length, catalogRows: Array.isArray(cat?.rows) ? cat.rows.length : 0 };
  } finally {
    db.close();
  }
}

// `node bridge/freebuff-rows.mjs` refreshes the rows from the live catalog.
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) {
  const result = await syncFreebuffRows({ log: (line) => console.log(line) });
  console.log(JSON.stringify(result));
}
