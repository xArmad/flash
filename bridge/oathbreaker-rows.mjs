/**
 * The Oathbreaker row: DeepSeek V4.1 Flash 1214 Abliterated, an uncensored
 * (abliterated) build of DeepSeek's 2026-12-14 checkpoint, served by
 * https://oathbreaker.ai/v1 as an OpenAI-compatible API.
 *
 * Owner 2026-12-15: "add oath breakers deepseek v4.1 flash 1214 abliterated
 * api to flash ... make sure to name it as abliterated so chats/agents know
 * which deepseek v4.1 flash im talking about." The OpenCode row is also named
 * "DeepSeek V4.1 Flash 1214", so the word "Abliterated" is the one thing that
 * tells the two apart in the picker, the Task menu and a chat's own model
 * line. `oathbreakerLabel` guarantees it even if the provider drops the word.
 *
 * Facts from the provider, read 2026-12-15 (never typed from memory):
 *   GET /v1/models: id `oathbreaker-deepseek-v4.1-flash-1214`, name
 *     "Oathbreaker DeepSeek — V4.1 Flash 1214 Abliterated", context_window
 *     524,288, max_output_tokens 32,768.
 *   The pinned `-1214` id never fails over to the older 1017 route, and it is
 *     the only id the holiday promo (free for Builder/Operator members until
 *     2026-12-25) covers; `oathbreaker-deepseek-v4.1-flash` bills normally.
 *   The gateway admits ~1.98 MB of prompt with a 32,768 output budget and
 *     refuses more with 400 `context_limit`; bodies over 3 MB answer 413.
 *
 * The key is stored only where every other key is: the engine row's
 * `api_key`. Nothing here writes it to the repository. The row is matched by
 * model id, so a provider rename updates it in place and its hash (which an
 * open chat names) never changes.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const OB_BASE_URL = "https://oathbreaker.ai/v1";
export const OB_ENDPOINT = "/v1/chat/completions";
export const OB_MODEL_ID = "oathbreaker-deepseek-v4.1-flash-1214";
export const OB_GROUP = "Oathbreaker";
/** Picker order: right after the OpenCode DeepSeek and the Claude rows, before SubQ (16). */
export const OB_ORDER = 15;

const ENGINE_DB = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");

/**
 * "Oathbreaker DeepSeek — V4.1 Flash 1214 Abliterated" → "DeepSeek V4.1 Flash
 * 1214 Abliterated": the provider prefix is the group, not the name. Whatever
 * the provider calls it, the label always says Abliterated.
 */
export function oathbreakerLabel(providerName = "") {
  let label = String(providerName || "").trim()
    .replace(/^oathbreaker\s+/i, "")
    .replace(/\s+[—–-]\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!label) label = "DeepSeek V4.1 Flash 1214";
  if (!/abliterated/i.test(label)) label = `${label} Abliterated`;
  return label;
}

export function oathbreakerTooltip(label) {
  return `${label} on Oathbreaker · uncensored (abliterated) DeepSeek, not the OpenCode one · text only · free for Builder/Operator members until 2026-12-25`;
}

/**
 * Oathbreaker does not list reasoning levels in `/v1/models`; its own API
 * states them when asked for a level it does not take: 400 "Invalid value for
 * reasoning_effort: must be one of none, minimal, low, medium, high, xhigh or
 * max." The probe sends a deliberately invalid level, which the gateway
 * validates before credit or inference (measured 2026-12-15: answered 400 on a
 * $0 balance, no tokens spent). The levels are parsed from that sentence.
 */
export function parseLevelSentence(message) {
  const m = /must be one of ([a-z ,]+?)\.?$/i.exec(String(message || "").trim());
  if (!m) return null;
  const levels = m[1].split(/,|\bor\b/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return levels.length ? levels : null;
}

export async function fetchOathbreakerLevels({ key, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  if (!key) return { ok: false, levels: null, why: "no key" };
  try {
    const r = await fetchImpl(`${OB_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: OB_MODEL_ID, messages: [{ role: "user", content: "." }], max_tokens: 1, reasoning_effort: "flash-level-probe" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let message = "";
    try { message = JSON.parse(text)?.error?.message || ""; } catch { /* not JSON */ }
    const levels = r.status === 400 ? parseLevelSentence(message) : null;
    if (!levels) return { ok: false, levels: null, why: `level probe answered HTTP ${r.status} without a level list` };
    return { ok: true, levels, why: "" };
  } catch (error) {
    return { ok: false, levels: null, why: `level probe failed: ${String(error?.message || error).slice(0, 120)}` };
  }
}

/** `{ok, entry, why}` from `GET /v1/models`; never throws, never prints the key. */
export async function fetchOathbreakerEntry({ key, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  if (!key) return { ok: false, entry: null, why: "no key" };
  try {
    const r = await fetchImpl(`${OB_BASE_URL}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { ok: false, entry: null, why: `catalogue answered HTTP ${r.status}` };
    const body = await r.json();
    const m = (body?.data || []).find((x) => x?.id === OB_MODEL_ID);
    if (!m) return { ok: true, entry: null, why: `${OB_MODEL_ID} is no longer listed` };
    return {
      ok: true,
      entry: {
        name: String(m.name || ""),
        context: Number(m.context_window) || null,
        output: Number(m.max_output_tokens) || null,
      },
      why: "",
    };
  } catch (error) {
    return { ok: false, entry: null, why: `catalogue unreachable: ${String(error?.message || error).slice(0, 120)}` };
  }
}

/** configuration.rs model_hash for an OpenAI row with a `/v1` base. */
export function oathbreakerRowHash(key, displayName) {
  const parts = [`${OB_BASE_URL}/chat/completions`, OB_MODEL_ID, key, displayName, OB_ENDPOINT];
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/**
 * Make the engine store hold exactly one Oathbreaker row. `key` adds or
 * replaces the key; without one the row keeps the key it has. `catalog` is
 * `fetchOathbreakerEntry`'s answer; only an answered catalogue may rename or
 * resize an existing row, so a network blip never flips it back and forth.
 * A catalogue that answered without the model hides the row (never deletes it).
 *
 * Returns {action: "added"|"updated"|"kept"|"hidden"|"none", hash}.
 */
export function reconcileOathbreakerRow(db, { key = "", catalog = null, levels = null, now = Date.now() } = {}) {
  const rows = db.prepare("select model_hash, api_key, hidden, display_name, tooltip_data, context_window_tokens, max_completion_tokens, sort_order, group_name, reasoning_levels_json from model_configs where model_id = ? order by hidden, sort_order").all(OB_MODEL_ID);
  const have = rows[0] || null;
  const useKey = String(key || have?.api_key || "").trim();
  if (!useKey) return { action: "none", hash: null };

  if (catalog?.ok && !catalog.entry) {
    if (have && !have.hidden) {
      db.prepare("update model_configs set hidden = 1, updated_at_ms = ? where model_hash = ?").run(now, have.model_hash);
      return { action: "hidden", hash: have.model_hash };
    }
    return { action: "kept", hash: have?.model_hash || null };
  }

  const entry = catalog?.ok ? catalog.entry : null;
  const label = entry ? oathbreakerLabel(entry.name) : have?.display_name || oathbreakerLabel("");
  const tooltip = oathbreakerTooltip(label);
  // Only the provider's numbers. A row made while the catalogue was down
  // stores no window rather than a typed one; the next good read fills it.
  const context = entry?.context || (have?.context_window_tokens ?? null);
  const output = entry?.output || (have?.max_completion_tokens ?? null);
  const levelsDoc = levels?.length ? JSON.stringify({ levels }) : (have?.reasoning_levels_json ?? null);

  if (!have) {
    const hash = oathbreakerRowHash(useKey, label);
    db.prepare(`insert into model_configs (
      model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
      model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
      custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
      context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
      thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json
    ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, null, ?, 0, '{}', 0, '{}', 0, '{}', ?, ?, null, null, null, ?, ?, ?, 0, ?)`)
      .run(hash, OB_ORDER, label, OB_BASE_URL, useKey, tooltip, OB_MODEL_ID, OB_ENDPOINT, context, output, now, now, OB_GROUP, levelsDoc);
    return { action: "added", hash };
  }

  const stale = have.api_key !== useKey
    || have.display_name !== label
    || have.tooltip_data !== tooltip
    || (have.context_window_tokens ?? null) !== context
    || (have.max_completion_tokens ?? null) !== output
    || have.group_name !== OB_GROUP
    || (have.reasoning_levels_json ?? null) !== levelsDoc
    || Boolean(have.hidden);
  if (!stale) return { action: "kept", hash: have.model_hash };
  db.prepare(`update model_configs set api_key = ?, display_name = ?, tooltip_data = ?, context_window_tokens = ?,
    max_completion_tokens = ?, group_name = ?, reasoning_levels_json = ?, hidden = 0, updated_at_ms = ? where model_hash = ?`)
    .run(useKey, label, tooltip, context, output, OB_GROUP, levelsDoc, now, have.model_hash);
  return { action: "updated", hash: have.model_hash };
}

/**
 * Open the engine store, read the catalogue and the level list with the row's
 * key (or `key`), and reconcile. A store with no Oathbreaker row and no `key`
 * is nothing to do: the row exists only once the owner has given a key.
 */
export async function syncOathbreakerRow({ key = "", dbPath = ENGINE_DB, log = () => {}, fetchImpl = fetch } = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet" };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const stored = db.prepare("select api_key from model_configs where model_id = ? and api_key <> '' order by hidden limit 1").get(OB_MODEL_ID)?.api_key || "";
    const useKey = String(key || stored).trim();
    if (!useKey) return { ok: true, action: "none" };
    const catalog = await fetchOathbreakerEntry({ key: useKey, fetchImpl });
    if (!catalog.ok && catalog.why) log(`oathbreaker catalogue: ${catalog.why} (row kept as it is)`);
    const probed = await fetchOathbreakerLevels({ key: useKey, fetchImpl });
    if (!probed.ok && probed.why) log(`oathbreaker levels: ${probed.why} (row keeps its levels)`);
    const result = reconcileOathbreakerRow(db, { key, catalog, levels: probed.levels });
    if (result.action !== "kept" && result.action !== "none") log(`oathbreaker row: ${result.action} ${result.hash}`);
    return { ok: true, catalog: { ok: catalog.ok, why: catalog.why }, levels: probed.levels, ...result };
  } finally {
    db.close();
  }
}

// `node bridge/oathbreaker-rows.mjs` with OATHBREAKER_API_KEY set adds or
// re-keys the row; with no key it refreshes the existing row from the catalogue.
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) {
  const result = await syncOathbreakerRow({ key: process.env.OATHBREAKER_API_KEY || "", log: (line) => console.log(line) });
  console.log(JSON.stringify(result));
}
