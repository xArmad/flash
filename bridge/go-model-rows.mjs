/**
 * The engine's DeepSeek picker rows, derived from the saved OpenCode keys.
 *
 * Owner 2026-11-29: on a new laptop four OpenCode keys were added and "the
 * opencode deepseek model was never added at all". Nothing in Flash wrote a
 * picker row; the rows on the first machine had been inserted by hand long
 * ago. Now the saved keys are the one source: every enabled key becomes one
 * row (model `deepseek-v4.1-flash` on OpenCode Go, the key in the row), in
 * rank order, and the first is the plain "DeepSeek V4.1 Flash" row the
 * picker shows. The engine already treats every opencode.ai row with the
 * same model id as one family and fails over across them by headroom
 * (inference.rs resolve_chain / same_go_family), so this is all it needs.
 *
 * A row whose key was forgotten or disabled is hidden (hidden=1), not
 * deleted, so an open chat that names it can finish. A row is matched to its
 * account by the engine's own model hash (configuration.rs model_hash), which
 * covers url, model, key, display name and endpoint: re-running with nothing
 * changed writes nothing.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const GO_ENDPOINT = "/v1/chat/completions";
export const GO_MODEL_ID = "deepseek-v4.1-flash";
export const GO_DISPLAY = "DeepSeek V4.1 Flash";
export const GO_GROUP = "OpenCode";
const GO_TOOLTIP = "DeepSeek V4.1 Flash on OpenCode Go · thinking off";
const GO_CONTEXT = 1_000_000;
const GO_MAX_OUT = 384_000;

export const ENGINE_DB = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");

/** The engine's request URL for an OpenAI row (configuration.rs append_standard_endpoint). */
export function requestUrl(baseUrl = GO_BASE_URL, endpoint = GO_ENDPOINT) {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, "");
  const tail = /\/v\d+$/.test(basePath) ? endpoint.replace(/^\/v1/, "") : endpoint;
  url.pathname = `${basePath}${tail}`;
  return url.toString();
}

/** configuration.rs model_hash for an OpenAI row: sha256 of url/model/key/name/endpoint, first 8 bytes. */
export function goRowHash(key, displayName) {
  const parts = [requestUrl(), GO_MODEL_ID, key, displayName, GO_ENDPOINT];
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/** The rows the saved keys call for, in order. Pure. */
export function desiredGoRows(keys) {
  const live = (keys || []).filter((k) => k && k.enabled !== false && !k.signedOut && String(k.key || "").length >= 8);
  return live.map((k, index) => {
    const displayName = index === 0 ? GO_DISPLAY : `${GO_DISPLAY} (Go ${index + 1})`;
    return { hash: goRowHash(k.key, displayName), displayName, key: k.key, accountId: k.id, order: index === 0 ? 0 : 100 + index };
  });
}

/**
 * Make the engine's OpenCode DeepSeek rows equal `keys`. `db` is an open
 * node:sqlite DatabaseSync (read-write). Returns {added, shown, hidden, kept}.
 */
export function reconcileGoRows(db, keys, { now = Date.now() } = {}) {
  const want = desiredGoRows(keys);
  const wantHashes = new Set(want.map((r) => r.hash));
  const existing = db.prepare("select model_hash, hidden, sort_order from model_configs where model_id = ? and base_url like '%opencode.ai%'").all(GO_MODEL_ID);
  const byHash = new Map(existing.map((r) => [r.model_hash, r]));
  const insert = db.prepare(`insert into model_configs (
    model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
    model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
    custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
    context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
    thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden
  ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, null, ?, 0, '{}', 0, '{}', 0, '{}', ?, ?, null, null, null, ?, ?, ?, 0)`);
  const show = db.prepare("update model_configs set hidden = 0, sort_order = ?, updated_at_ms = ? where model_hash = ?");
  const hide = db.prepare("update model_configs set hidden = 1, updated_at_ms = ? where model_hash = ?");
  const out = { added: [], shown: [], hidden: [], kept: [] };
  for (const row of want) {
    const have = byHash.get(row.hash);
    if (!have) {
      insert.run(row.hash, row.order, row.displayName, GO_BASE_URL, row.key, GO_TOOLTIP, GO_MODEL_ID, GO_ENDPOINT, GO_CONTEXT, GO_MAX_OUT, now, now, GO_GROUP);
      out.added.push(row.hash);
    } else if (have.hidden || have.sort_order !== row.order) {
      show.run(row.order, now, row.hash);
      out.shown.push(row.hash);
    } else {
      out.kept.push(row.hash);
    }
  }
  for (const row of existing) {
    if (!wantHashes.has(row.model_hash) && !row.hidden) {
      hide.run(now, row.model_hash);
      out.hidden.push(row.model_hash);
    }
  }
  return out;
}

/** Open the engine store and reconcile. Missing store: nothing to do yet (the engine creates it on first start). */
export async function syncGoRows(keys, { dbPath = ENGINE_DB, log = () => {} } = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet", dbPath };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const result = reconcileGoRows(db, keys);
    if (result.added.length || result.shown.length || result.hidden.length) {
      log(`go rows: +${result.added.length} shown ${result.shown.length} hidden ${result.hidden.length} kept ${result.kept.length}`);
    }
    return { ok: true, ...result };
  } finally {
    db.close();
  }
}
