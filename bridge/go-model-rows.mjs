/**
 * The engine's OpenCode picker rows, derived from the saved OpenCode keys and
 * named from the provider's own catalogue.
 *
 * Owner 2026-11-29: on a new laptop four OpenCode keys were added and "the
 * opencode deepseek model was never added at all". Nothing in Flash wrote a
 * picker row; the rows on the first machine had been inserted by hand long
 * ago. Now the saved keys are the one source: every enabled key becomes one
 * row per served model, on OpenCode Go, in rank order.
 *
 * Owner 2026-12-08: "update the naming and never make any models naming or
 * stuff like that stale". A row's display name, tooltip and context now come
 * from the provider's `/models` list (go-catalog.mjs), so a provider rename
 * lands here instead of in a hand-typed string. Only when the catalogue is
 * unreachable does a name get derived from the id, which cannot go stale
 * because it is a function of the id.
 *
 * The engine treats every opencode.ai row with the same model id as one
 * family and fails over inside that family by headroom (inference.rs
 * resolve_chain / same_go_family). Two model ids are two families, so one Go
 * model is never served by another; adding a second model would be a separate
 * family, never a replacement for Flash.
 *
 * A row is matched by (model_id, api_key), NOT by its hash, for two reasons.
 * configuration.rs model_hash covers the display name, so a rename would
 * otherwise be a new row; and this store already holds rows whose hash was
 * not produced here. Matching by model and key means a rename updates the
 * name in place, the hash never changes, and an open chat that names the row
 * keeps working. A row whose key was forgotten or disabled is hidden, never
 * deleted.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GO_BASE_URL, GO_ENDPOINT, ZEN_BASE_URL, goCatalog, goLabel, goLevels, nameFromId } from "./go-catalog.mjs";

export { GO_BASE_URL, GO_ENDPOINT };
export const GO_MODEL_ID = "deepseek-v4.1-flash";
/**
 * The name the row carries when the catalogue cannot be read. Derived from the
 * id, so it tracks the id every time; the catalogue's own name wins when it is
 * available (`deepseek-v4.1-flash` is published as "DeepSeek V4.1 Flash 1017").
 */
export const GO_DISPLAY = nameFromId(GO_MODEL_ID);
export const GO_GROUP = "OpenCode";
/**
 * The one model id the Task tool advertises as its cheap child. An id, never a
 * name: the name is looked up, so a rename cannot make the menu lie.
 */
export const GO_TASK_MODEL = GO_MODEL_ID;

/**
 * The models that get a picker row: one per saved key for each entry, in tier
 * order. Stable ids only; the label is looked up in the catalogue.
 *
 * Flash is the only paid model offered, and that is a measured decision, not a
 * default. Owner, 2026-12-08: "You better not add the pro model ... pro is on
 * 0813 and 1017 is better according to comparisons and rankings." Verified
 * against DeepSeek's own model table: `deepseek-flash` is
 * DeepSeek-V4.1-Flash-1017, `deepseek-v4-pro` is DeepSeek-V4-Pro-0813, so the
 * "bigger" model is two months older. And the head-to-head puts Flash ahead:
 * Artificial Analysis Intelligence Index 32 (max) vs 23, Terminal-Bench 4.1
 * 38.5% vs 6.7%, DeepSWE 77.0 vs 62.7, and Flash costs 5.7x less per output
 * token. Pro wins only narrow knowledge probes (CritPt v2 hard, SimpleQA
 * Verified, Tax Agent Bench).
 *
 * The one live measurement that pointed the other way also pointed at cost:
 * on an identical prompt Pro charged 24x the plan's allowance and reasoned
 * ~150x longer. That is Pro being slow and expensive, not better.
 *
 * Do not add a model here because its name sounds larger. Add it when the
 * provider's current checkpoint is newer AND the published comparison says it
 * wins, and record both facts in this comment.
 */
export const GO_MODELS = [
  { id: GO_MODEL_ID, tier: 0 },
];

/**
 * What a paid Go row reserves for output. Not the catalogue's published limit:
 * the engine's history budget is `window - window/10 - output`, so storing
 * 384,000 against a 1M window would take 318K tokens of history away. The live
 * primary row has always reserved 65,536 and that is what this keeps. This is
 * a reservation the engine makes, not a claim about the model, and it is
 * never shown as the model's limit.
 */
const GO_MAX_OUT = 65_536;

/**
 * The one place a row's tooltip is worded. It takes the catalogue's own name
 * and its own facts, so a tooltip cannot claim something the provider stopped
 * offering. "text only" is stated only for a model whose card omits image
 * input, which is the difference a chat notices first.
 */
export function goTooltip(label, entry = null) {
  if (!entry) return `${label} on OpenCode Go`;
  const textOnly = entry.input?.length && !entry.input.some((m) => /^image\//.test(m)) ? " · text only" : "";
  const efforts = entry.efforts?.length ? ` · effort ${entry.efforts.join("|")}` : "";
  const released = entry.release ? ` · ${entry.release} checkpoint` : "";
  return `${label} on OpenCode Go${textOnly}${efforts}${released}`;
}

/**
 * Free OpenCode models this bridge keeps in the picker beside DeepSeek. The
 * name, window and reasoning levels all come from the provider's catalogue at
 * reconcile time; nothing about the model is typed here. What stays is only
 * what the catalogue cannot express: the picker order, and that the row sends
 * no output cap.
 *
 * `outputTokens: null` means the row sends no output cap, which is the only
 * way to offer a model whose published output limit equals its input window:
 * the engine's budget is `window - window/10 - output`, so storing 4,194,304
 * as the cap would leave a 1-token history budget. Measured against the Go
 * gateway on 2026-12-08: a 3.9M-token prompt plus 1,024 output tokens was
 * accepted in one request, so the two limits are not a shared budget; text and
 * tool calls stream with no cap at all.
 *
 * The row is keyed to one account and matched by (model_id, key), never by a
 * recomputed hash: an existing row for the same model and key is reused
 * whatever its hash, and one key gets one row.
 */
export const FREE_ROWS = [
  {
    modelId: "subq-savant-1.4-free",
    // The catalogue's own name for the id; the tooltip is completed from it.
    display: nameFromId("subq-savant-1.4-free"),
    tooltipSuffix:
      "no Off · images + PDF · free for a limited time, own daily request limit; requests are retained for misuse review",
    outputTokens: null,
    order: 16,
  },
];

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
export function goRowHash(key, displayName, modelId = GO_MODEL_ID) {
  return rowHash(modelId, key, displayName);
}

/** The same hash for any model id: what a new row for it is keyed by. */
export function rowHash(modelId, key, displayName) {
  const parts = [requestUrl(), modelId, key, displayName, GO_ENDPOINT];
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/** The row a new free model gets: its own model id, display name and hash. */
export function freeRowHash(modelId, key, displayName) {
  return rowHash(modelId, key, displayName);
}

/**
 * True when `id` is a model this bridge owns and hides itself when the key
 * goes away. The free rows have their own lifecycle and are left alone.
 */
export function isBridgeModelId(id, models = GO_MODELS) {
  return models.some((m) => m.id === id);
}

/** A key that may answer: ticked as a backup, or the one picked in the panel. */
function usable(k) {
  return Boolean(k) && (k.enabled !== false || k.picked === true) && !k.signedOut && String(k.key || "").length >= 8;
}

/**
 * Tell the engine which account was picked and what follows when it runs out
 * (inference.rs resolve_chain). The picker lists one row per model, so a chat
 * cannot name the account itself.
 */
function writeRouting(db, keys, mode) {
  const key = (keys || []).find((k) => k?.picked && usable(k))?.key;
  const picked = key
    ? db.prepare("select model_hash from model_configs where base_url like '%opencode.ai%' and api_key = ? order by model_hash").all(key).map((row) => row.model_hash)
    : [];
  db.prepare(`insert into service_settings (setting_key, value_json, updated_at_ms) values ('go_routing', ?, ?)
    on conflict(setting_key) do update set value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms
    where value_json <> excluded.value_json`).run(JSON.stringify({ picked, mode }), Date.now());
}

/**
 * Every row the saved keys call for, in picker order.
 *
 * ONE visible row per model, however many accounts are saved. The owner,
 * 2026-12-08: "they shouldnt exist bro, we have automatic routing between
 * accounts, is it going to add an account specific model for every account we
 * add? i dont want that shit." He is right, and the extra rows were never
 * needed for routing:
 *
 *   - `resolve_chain` (inference.rs) builds the failover chain from
 *     `store.models()`, which returns EVERY row, hidden included. A hidden row
 *     still serves its account and still takes part in failover.
 *   - `store.model(&hash)` has no hidden filter, so a chat that already names
 *     any row keeps resolving it.
 *   - Only the picker and the Task menu read `visible_models()`, so hiding a
 *     row removes it from the list the owner sees and changes nothing else.
 *
 * So the first account (by saved rank) owns the one visible row, and every
 * other account gets a hidden row with the SAME name. A chat picked from the
 * one visible row fails over across all of them by headroom, and the picker
 * shows one entry per model no matter how many accounts are added later. No
 * "(Go N)" suffix exists any more: there is nothing to disambiguate.
 */
export function desiredGoRows(keys, { catalog = null, zen = null, models = GO_MODELS } = {}) {
  const live = (keys || []).filter(usable);
  const rows = [];
  const ordered = [...models].sort((a, b) => a.tier - b.tier);
  for (const model of ordered) {
    if (catalog && catalog.ok && !catalog.models.has(model.id)) continue; // the plan dropped it
    const entry = catalog?.models?.get?.(model.id) || null;
    const label = goLabel(model.id, catalog);
    live.forEach((k, index) => {
      const visible = index === 0;
      rows.push({
        hash: goRowHash(k.key, label, model.id),
        displayName: label,
        named: Boolean(entry?.name),
        key: k.key,
        modelId: model.id,
        // The first account's row is the model the owner picks; the rest are
        // failover carriers that are never listed. They sort far below every
        // visible row so they can never lead the chain order.
        hidden: !visible,
        group: model.tier === 0 ? GO_GROUP : `${GO_GROUP} · ${label}`,
        tooltip: goTooltip(label, entry),
        // The catalogue's published window; null when it has none (the engine
        // then claims none). Never a typed size.
        context: Number(entry?.context) || null,
        output: GO_MAX_OUT,
        levels: goLevels(model.id, catalog, zen),
        order: visible ? model.tier : 1000 + model.tier + index,
      });
    });
  }
  return rows;
}

/**
 * One row per free model, on the first enabled key: the provider serves a free
 * model on the subscription key itself, and one key is enough for it. The
 * engine treats every OpenCode row with the same model id as one family, so a
 * second account's copy would be a duplicate the picker does not need.
 *
 * The name comes from the catalogue, so a provider rename reaches the picker
 * here too; a `-free` id is its own catalogue entry, and a name derived from
 * the id is the fallback.
 */
export function freeRowsForKeys(keys, { catalog = null, zen = null } = {}) {
  const live = (keys || []).filter(usable);
  if (!live.length) return [];
  // A retired free model answers 410 Gone. Only two lists that were both read can say so.
  const retired = (id) => Boolean(catalog?.ok && zen?.ok) && !catalog.models.has(id) && !zen.models.has(id);
  return FREE_ROWS.filter((row) => !retired(row.modelId)).map((row) => {
    const display = goLabel(row.modelId, catalog);
    const entry = catalog?.models?.get?.(row.modelId) || null;
    return {
      ...row,
      display,
      named: Boolean(entry?.name),
      contextTokens: Number(entry?.context) || null,
      levels: goLevels(row.modelId, catalog, zen),
      tooltip: `${display} on OpenCode Go · ${row.tooltipSuffix}`,
      key: live[0].key,
      accountId: live[0].id,
    };
  });
}

/**
 * Make the engine's OpenCode rows equal the saved keys: the per-key paid rows
 * plus one row per free model, on the first enabled key. `db` is an open
 * node:sqlite DatabaseSync (read-write).
 *
 * Paid rows are matched by (model_id, api_key), so the three things that can
 * change without the row changing — a provider rename, a new tooltip, a new
 * context limit — update the existing row in place and its hash stays put. The
 * live store also holds rows whose hash was not produced by `goRowHash`;
 * matching by model and key reuses them instead of creating duplicates.
 *
 * Returns {added, shown, hidden, renamed, kept}.
 */
export function reconcileGoRows(db, keys, { now = Date.now(), catalog = null, zen = null, models = GO_MODELS } = {}) {
  const want = desiredGoRows(keys, { catalog, zen, models });
  const existing = db
    .prepare("select model_hash, model_id, api_key, hidden, sort_order, display_name, tooltip_data, context_window_tokens, max_completion_tokens, group_name, reasoning_levels_json from model_configs where base_url like '%opencode.ai%' order by hidden, sort_order")
    .all();
  // A key can have two rows for one model: the live store holds a hidden twin
  // left by an earlier naming scheme. `order by hidden` puts visible rows first
  // and the Map keeps the last one it sees, so the VISIBLE row must win. If the
  // hidden twin won instead, the sync would hide the row an open chat is using
  // and show the twin: same model, different hash, a visible change to the
  // owner's chat for no reason.
  const byModelKey = new Map();
  for (const row of existing) {
    const key = `${row.model_id}\0${row.api_key}`;
    const seen = byModelKey.get(key);
    if (!seen || (seen.hidden && !row.hidden)) byModelKey.set(key, row);
  }
  // A retired row (key blanked) is not reachable by its old key any more, so a
  // key that comes back would otherwise insert a second row for the same
  // account. Keep the blank rows too, under their id, and reuse one when the
  // key returns.
  const retiredByModelKey = new Map();
  for (const row of existing) {
    if (String(row.api_key || "").length === 0) retiredByModelKey.set(row.model_id, (retiredByModelKey.get(row.model_id) || []).concat(row));
  }
  const insert = db.prepare(`insert into model_configs (
    model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
    model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
    custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
    context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
    thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json
  ) values (?, ?, ?, 'openai', ?, 0, ?, ?, ?, null, ?, 0, '{}', 0, '{}', 0, '{}', ?, ?, null, null, null, ?, ?, ?, ?, ?)`);
  // Sets visibility, order and the catalogue fields in one statement, so a
  // row that becomes a failover carrier (or the first account's visible row)
  // transitions without ever being deleted or given a new hash.
  const settle = db.prepare(`update model_configs set hidden = ?, sort_order = ?, display_name = ?, tooltip_data = ?,
    context_window_tokens = ?, max_completion_tokens = ?, group_name = ?, reasoning_levels_json = ?, updated_at_ms = ? where model_hash = ?`);
  const hide = db.prepare("update model_configs set hidden = 1, updated_at_ms = ? where model_hash = ?");
  // A retired row keeps its hash and fields but loses its key, so the engine
  // never spends a fallback slot on an account that can no longer answer.
  const retire = db.prepare("update model_configs set api_key = '', updated_at_ms = ? where model_hash = ?");
  /** The row of this model and key, or one whose key was removed, given this key. */
  const claim = (modelId, key) => {
    const found = byModelKey.get(`${modelId}\0${key}`);
    if (found) return found;
    const spare = (retiredByModelKey.get(modelId) || []).shift();
    if (spare) {
      db.prepare("update model_configs set api_key = ?, updated_at_ms = ? where model_hash = ?").run(key, now, spare.model_hash);
      spare.api_key = key;
    }
    return spare;
  };
  const out = { added: [], shown: [], hidden: [], renamed: [], kept: [] };
  const kept = new Set();
  // Only a readable catalogue may rename a row. A sync that ran without one
  // (no key, no network) derives a name from the id for a NEW row, but must not
  // flip an existing catalogue name back to that guess: the next good read
  // would flip it forward again, and the row would churn.
  const mayRename = Boolean(catalog?.ok);
  /** An answer that leaves a model's name out is not a rename: the row keeps its words. */
  const words = (row, have, label) => (row.named ? { label, tooltip: row.tooltip } : { label: have.display_name, tooltip: have.tooltip_data });
  for (const row of want) {
    const have = claim(row.modelId, row.key);
    const wantHidden = row.hidden === true;
    if (!have) {
      insert.run(row.hash, row.order, row.displayName, GO_BASE_URL, row.key, row.tooltip, row.modelId, GO_ENDPOINT, row.context, row.output, now, now, row.group, wantHidden ? 1 : 0, row.levels);
      out.added.push(row.hash);
      kept.add(row.hash);
      continue;
    }
    kept.add(have.model_hash);
    const { label, tooltip } = words(row, have, row.displayName);
    const stale = mayRename && (
      have.display_name !== label
      || have.tooltip_data !== tooltip
      || (have.context_window_tokens ?? null) !== row.context
      || Number(have.max_completion_tokens) !== row.output
      || have.group_name !== row.group
      || have.sort_order !== row.order
      || Boolean(have.hidden) !== wantHidden
      || (have.reasoning_levels_json ?? null) !== row.levels
    );
    if (stale) {
      settle.run(wantHidden ? 1 : 0, row.order, label, tooltip, row.context, row.output, row.group, row.levels, now, have.model_hash);
      if (Boolean(have.hidden) !== wantHidden) (wantHidden ? out.hidden : out.shown).push(have.model_hash);
      if (have.display_name !== label) out.renamed.push(have.model_hash);
    } else {
      out.kept.push(have.model_hash);
    }
  }
  for (const row of freeRowsForKeys(keys, { catalog, zen })) {
    const have = claim(row.modelId, row.key);
    if (have) {
      // Same rule as the paid rows: a free row's name is refreshed only from a
      // catalogue that answered. A free row is always visible.
      const { label, tooltip } = words(row, have, row.display);
      const stale = mayRename && (
        have.display_name !== label
        || have.tooltip_data !== tooltip
        || (have.context_window_tokens ?? null) !== row.contextTokens
        || (have.max_completion_tokens ?? null) !== row.outputTokens
        || have.group_name !== GO_GROUP
        || have.sort_order !== row.order
        || Boolean(have.hidden)
        || (have.reasoning_levels_json ?? null) !== row.levels
      );
      if (stale) {
        settle.run(0, row.order, label, tooltip, row.contextTokens, row.outputTokens, GO_GROUP, row.levels, now, have.model_hash);
        if (have.display_name !== label) out.renamed.push(have.model_hash);
        if (have.hidden) out.shown.push(have.model_hash);
      } else {
        out.kept.push(have.model_hash);
      }
      kept.add(have.model_hash);
      continue;
    }
    const hash = freeRowHash(row.modelId, row.key, row.display);
    insert.run(hash, row.order, row.display, GO_BASE_URL, row.key, row.tooltip, row.modelId, GO_ENDPOINT, row.contextTokens, row.outputTokens, now, now, GO_GROUP, 0, row.levels);
    kept.add(hash);
    out.added.push(hash);
  }
  for (const row of existing) {
    if (kept.has(row.model_hash)) continue;
    if (row.hidden) {
      // A carrier whose key is gone (or a twin left by an older naming
      // scheme). It is already out of the picker, so there is no visibility
      // change to report, but its key is blanked so the engine stops offering
      // it as a fallback hop (is_retired_row). The row itself stays for an open
      // chat that names it; nothing is deleted.
      if (String(row.api_key || "").length) retire.run(now, row.model_hash);
      continue;
    }
    hide.run(now, row.model_hash);
    if (String(row.api_key || "").length) retire.run(now, row.model_hash);
    out.hidden.push(row.model_hash);
  }
  return out;
}

/**
 * Open the engine store, read the catalogue once, and reconcile. A missing
 * store is nothing to do yet (the engine creates it on first start). The
 * catalogue needs one enabled key; without a key or a network the row keeps
 * the name it has, and a name derived from the id is used only for a row that
 * does not exist yet.
 */
export async function syncGoRows(keys, { dbPath = ENGINE_DB, log = () => {}, catalog: injected = null, zen: injectedZen = null, models = GO_MODELS, mode = "order" } = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet", dbPath };
  let catalog = injected;
  let zen = injectedZen;
  const key = (keys || []).find(usable)?.key || "";
  if (!catalog) {
    catalog = await goCatalog({ key });
    if (!catalog.ok && catalog.why) log(`go catalogue: ${catalog.why} (rows keep what they have)`);
  }
  // OpenCode's main catalogue says whether a model's thinking can be turned
  // off, which the Go catalogue omits.
  if (!zen && key) zen = await goCatalog({ base: ZEN_BASE_URL, key });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const result = reconcileGoRows(db, keys, { catalog, zen, models });
    writeRouting(db, keys, mode);
    if (result.added.length || result.shown.length || result.hidden.length || result.renamed.length) {
      log(`go rows: +${result.added.length} renamed ${result.renamed.length} shown ${result.shown.length} hidden ${result.hidden.length} kept ${result.kept.length}`);
    }
    return { ok: true, catalog: { ok: catalog?.ok ?? false, at: catalog?.at ?? null, why: catalog?.why ?? "" }, ...result };
  } finally {
    db.close();
  }
}
