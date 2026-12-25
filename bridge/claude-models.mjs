/**
 * ?86 2026-11-10 — the one source for WHICH Claude models Flash offers.
 *
 * The source of truth is Anthropic's own list: GET /v1/models, read with the
 * credential Flash already holds (the Console key, or the OAuth token). It
 * answers id, display_name and created_at; context window / max output /
 * price come from the model's documented family defaults below, which an
 * entry in FAMILY_FACTS keeps.
 *
 * The refresh (panel "Refresh models" and _sync_claude_models.mjs) reconciles:
 *   1. the byok picker rows: one row per live model, hash computed exactly as
 *      the server does (model/configuration.rs model_hash: sha256 of
 *      request_url, model_id, api_key, display_name, endpoint; first 8 bytes),
 *      placed on the native Claude transport; retired ids are hidden, not
 *      deleted (a chat may still name them);
 *   2. a `claude-models.json` snapshot beside the accounts (what the list was,
 *      when it was fetched) that /control serves and the panel shows.
 *
 * Nothing here spends tokens: /v1/models is a free GET.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { nameFromId } from "./go-catalog.mjs";
import { writeJsonFile } from "./atomic-json.mjs";

// The one transport for Claude rows. New rows are not allowed to inherit a
// loopback URL or session header: the native engine must own the shared
// quality layer for every model the picker adds.
const NATIVE_CLAUDE_BASE = "http://127.0.0.1:8771";
export const CLAUDE_NATIVE = Object.freeze({
  baseUrl: NATIVE_CLAUDE_BASE,
  requestUrl: `${NATIVE_CLAUDE_BASE}/v1/messages`,
  apiKey: "claude-local-transport",
  customHeaders: Object.freeze({ "x-session-affinity": "{{SessionId}}" }),
});

/** Owner 2026-12-14: a rename must land the same hour, not the same day; the
 * list is one free GET. */
export const CLAUDE_MODELS_REFRESH_MS = 30 * 60 * 1000;
const MODELS_URL = process.env.FLASH_ANTHROPIC_BASE
  ? `${String(process.env.FLASH_ANTHROPIC_BASE).replace(/\/+$/, "")}/v1/models?limit=100`
  : "https://api.anthropic.com/v1/models?limit=100";

/**
 * Documented per-family facts, newest generation first. `test` matches the
 * model id; the first match wins. Prices are USD per million tokens
 * (input, output, cache read, 5-minute cache write) from the pricing table;
 * a model whose price is not listed here gets no cost (the panel then shows none)
 * rather than a guess.
 */
export const FAMILY_FACTS = [
  // Fable 5.2 cache reads are 0.025x base ($0.20/MTok), not 0.1x; 1h writes
  // are 2x base ($16/MTok). Source: platform.claude.com prompt-caching table.
  { test: /^claude-fable-5-2/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16 }, thinking: "adaptive-always" },
  { test: /^claude-fable-5-1/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }, thinking: "adaptive-always" },
  { test: /^claude-fable-5(?!-)/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }, thinking: "adaptive-always" },
  { test: /^claude-opus-5-[56]/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, thinking: "adaptive-always" },
  { test: /^claude-opus-5(?!-)/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, thinking: "adaptive" },
  { test: /^claude-opus-4-[78]/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, thinking: "adaptive", effort: "xhigh" },
  { test: /^claude-opus-4-6/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, thinking: "adaptive", effort: "high" },
  { test: /^claude-opus-4-5/, contextWindow: 200_000, maxTokens: 64_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }, thinking: "enabled", effort: "high" },
  { test: /^claude-sonnet-5-[56]/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, thinking: "adaptive" },
  { test: /^claude-sonnet-5(?!-)/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, thinking: "adaptive" },
  { test: /^claude-sonnet-4-6/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, thinking: "adaptive", effort: "high" },
  { test: /^claude-haiku-5-5/, contextWindow: 1_000_000, maxTokens: 128_000, cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, thinking: "adaptive" },
  { test: /^claude-haiku-4-5/, contextWindow: 200_000, maxTokens: 64_000, cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, thinking: "enabled", effort: null },
];

export const SNAPSHOT_FILE = process.env.FLASH_CLAUDE_MODELS_SNAPSHOT
  || path.join(process.env.FLASH_CLAUDE_ACCOUNTS || path.join(import.meta.dirname, "claude-accounts"), "claude-models.json");
let listed = { mtimeMs: -1, models: new Map() };

/** What Anthropic published for a model, from the last synced list. */
function publishedModel(id) {
  try {
    const { mtimeMs } = fs.statSync(SNAPSHOT_FILE);
    if (mtimeMs !== listed.mtimeMs) {
      listed = { mtimeMs, models: new Map(readSnapshot(SNAPSHOT_FILE).models.map((m) => [m.id, m])) };
    }
  } catch { return null; }
  return listed.models.get(id) || null;
}

/**
 * A model's size comes from Anthropic's list when it is there. A model newer
 * than the table above used to be treated as a 200K one: Opus 5.6 lost old tool
 * output at a fifth of its real window.
 */
export function factsFor(modelId) {
  const id = String(modelId || "");
  const family = FAMILY_FACTS.find((f) => f.test.test(id));
  const published = publishedModel(id);
  const noXhigh = Array.isArray(published?.levels) && !published.levels.includes("xhigh");
  return {
    contextWindow: published?.contextWindow || family?.contextWindow || 200_000,
    maxTokens: published?.maxTokens || family?.maxTokens || 64_000,
    cost: family?.cost || null,
    thinking: family?.thinking || "adaptive",
    // The highest level it takes below max; null when it takes none.
    effort: family?.effort === null ? null : family?.effort || (noXhigh ? "high" : "xhigh"),
  };
}

/** "Claude Fable 5.2" -> "Fable 5.2" (the picker label the other rows use). */
export function pickerLabel(displayName, id) {
  const name = String(displayName || "").replace(/^Claude\s+/i, "").trim();
  if (name) return name;
  return String(id || "").replace(/^claude-/, "").replace(/-(\d)/g, " $1").replace(/(\d) (\d)/g, "$1.$2").replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * The effort levels Anthropic publishes for one model, in its own order:
 * `capabilities.effort.<level>.supported`. Read 2026-12-15: Sonnet 4.6 and
 * Opus 4.6 have no xhigh, Opus 4.5 has neither xhigh nor max, and Haiku 4.5
 * has no effort at all (`effort.supported: false`). Unknown shape → null,
 * which the engine shows as no Effort menu rather than a guessed one.
 */
export const ANTHROPIC_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
export function claudeLevels(capabilities) {
  const effort = capabilities?.effort;
  if (!effort || effort.supported !== true) return null;
  const levels = ANTHROPIC_EFFORT_ORDER.filter((level) => effort[level]?.supported === true);
  return levels.length ? levels : null;
}

/** The engine's stored form (tuning.rs `published_levels`). */
export function levelsJson(levels, defaultLevel = null) {
  if (!Array.isArray(levels) || !levels.length) return null;
  const doc = { levels };
  if (defaultLevel && levels.includes(defaultLevel)) doc.default = defaultLevel;
  return JSON.stringify(doc);
}

/**
 * Anthropic's /v1/models answers id, display_name, created_at, and the
 * model's own max_input_tokens, max_tokens and capabilities. FAMILY_FACTS
 * below now carries only what the list does not: price and thinking shape.
 */
export async function fetchClaudeModels(auth, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const headers = { "anthropic-version": "2023-06-01", accept: "application/json" };
  if (auth?.apiKey) headers["x-api-key"] = auth.apiKey;
  else if (auth?.oauth) { headers.authorization = `Bearer ${auth.oauth}`; headers["anthropic-beta"] = "oauth-2025-04-20"; }
  else return { ok: false, models: [], status: 0, error: "no credential" };
  try {
    const res = await fetchImpl(MODELS_URL, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, models: [], status: res.status, error: String(body?.error?.message || res.status) };
    const models = (Array.isArray(body?.data) ? body.data : [])
      .filter((m) => typeof m?.id === "string" && m.id.startsWith("claude-"))
      .map((m) => ({
        id: m.id,
        displayName: String(m.display_name || ""),
        createdAt: String(m.created_at || ""),
        // The model's own published facts. The window and output limit are
        // the provider's numbers, never a family guess.
        contextWindow: Number(m.max_input_tokens) || null,
        maxTokens: Number(m.max_tokens) || null,
        levels: claudeLevels(m.capabilities),
      }));
    // Believed, an empty list would hide every Claude row.
    if (!models.length) return { ok: false, models: [], status: res.status, error: "Anthropic's model list was empty" };
    return { ok: true, models, status: res.status, error: "" };
  } catch (error) {
    return { ok: false, models: [], status: 0, error: String(error?.message || error) };
  }
}

/**
 * The order the picker shows: the strongest family first (fable, opus,
 * sonnet, haiku), newest version first inside a family. Anthropic's own
 * overview lists the current lineup in that family order.
 */
export function sortForPicker(models) {
  const key = (id) => {
    const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/);
    if (!m) return [0, 0, 0];
    const fam = { fable: 5, mythos: 5, opus: 4, sonnet: 3, haiku: 2 }[m[1]] || 1;
    return [fam, Number(m[2]), Number(m[3] || 0)];
  };
  return [...models].sort((a, b) => {
    const ka = key(a.id); const kb = key(b.id);
    return kb[0] - ka[0] || kb[1] - ka[1] || kb[2] - ka[2] || String(a.id).localeCompare(String(b.id));
  });
}

// ----- the three copies -----------------------------------------------------

/**
 * A row's window, output limit and levels, from Anthropic's own answer only.
 * `effort` is the level a row sends when the picker names none: Anthropic's
 * `medium` when the model publishes it, else its first published level, else
 * null (Haiku 4.5 publishes no effort, so none is sent). A model the list
 * gives no window for gets none (the engine then claims none).
 */
export function publishedFacts(m) {
  const levels = Array.isArray(m?.levels) && m.levels.length ? m.levels : null;
  const effort = levels ? (levels.includes("medium") ? "medium" : levels[0]) : null;
  return {
    contextWindow: Number(m?.contextWindow) || null,
    maxTokens: Number(m?.maxTokens) || null,
    effort,
    levelsJson: levelsJson(levels, effort),
  };
}

/** The byok server's model_hash, byte for byte (configuration.rs model_hash). */
export function byokModelHash({ requestUrl, modelId, apiKey, displayName, endpoint, modelType = "openai" }) {
  // The server hashes an Anthropic URL that already includes /v1/messages and
  // does not add the (empty) OpenAI endpoint. OpenAI keeps its five-part form.
  const parts = [requestUrl, modelId, apiKey, displayName];
  if (modelType !== "anthropic") parts.push(endpoint);
  return createHash("sha256").update(parts.join("\n")).digest().subarray(0, 8).toString("hex");
}

/**
 * Reconcile the picker rows. `db` is an open node:sqlite DatabaseSync on the
 * byok store (the caller decides read-only vs read-write and closes it).
 * Returns {added, hidden, repaired}. A model Anthropic no longer lists is
 * hidden (hidden=1) so an open chat that still names it can finish. An
 * existing row whose facts limits or effort drifted is repaired in place;
 * its hash, transport and other fields are left alone.
 */
export function syncByokRows(db, liveModels, { now = Date.now() } = {}) {
  // A new Claude row always points at the native engine. Cloning a transport
  // from an existing row let an old install create new models on a local
  // slot, where the bridge, not the native parent, ran the quality layer.
  const existing = db.prepare("select model_id, hidden, sort_order, display_name, tooltip_data, context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort, reasoning_levels_json from model_configs where model_id like 'claude-%'").all();
  const byId = new Map(existing.map((r) => [r.model_id, r]));
  const liveIds = new Set(liveModels.map((m) => m.id));
  const sorted = sortForPicker(liveModels);
  const insert = db.prepare(`insert into model_configs (
    model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
    model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
    custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
    context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
    thinking_budget_tokens, created_at_ms, updated_at_ms, group_name, hidden, reasoning_levels_json
  ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
  const setOrder = db.prepare("update model_configs set sort_order = ?, hidden = 0, updated_at_ms = ? where model_id = ?");
  const hide = db.prepare("update model_configs set hidden = 1, updated_at_ms = ? where model_id = ?");
  const repair = db.prepare("update model_configs set context_window_tokens = ?, max_completion_tokens = ?, anthropic_max_tokens = ?, anthropic_thinking_effort = ?, reasoning_levels_json = ?, updated_at_ms = ? where model_id = ?");
  // Owner 2026-12-14: a provider rename must reach the picker. Anthropic's
  // display_name is the source; the row is renamed in place and keeps its
  // hash, so an open chat that names the row still resolves it.
  const rename = db.prepare("update model_configs set display_name = ?, tooltip_data = ?, updated_at_ms = ? where model_id = ?");
  const added = []; const hidden = []; const repaired = []; const renamed = [];
  let order = 1; // 0 is the Flash row
  for (const m of sorted) {
    const label = pickerLabel(m.displayName, m.id);
    const tooltip = `Claude via Flash. ${label}. Listed by Anthropic /v1/models.`;
    const facts = publishedFacts(m);
    const row = byId.get(m.id);
    if (row) {
      if (m.displayName && (row.display_name !== label || row.tooltip_data !== tooltip)) {
        rename.run(label, tooltip, now, m.id);
        if (row.display_name !== label) renamed.push(m.id);
      }
      if (row.context_window_tokens !== facts.contextWindow
          || row.max_completion_tokens !== facts.maxTokens
          || row.anthropic_max_tokens !== facts.maxTokens
          || row.anthropic_thinking_effort !== facts.effort
          || row.reasoning_levels_json !== facts.levelsJson) {
        repair.run(facts.contextWindow, facts.maxTokens, facts.maxTokens, facts.effort, facts.levelsJson, now, m.id);
        repaired.push(m.id);
      }
      if (row.sort_order !== order || row.hidden) setOrder.run(order, now, m.id);
    } else {
      // A new row's limits belong to the model, not to another row. The
      // transport itself is fixed: no loopback URL, key, or session header can
      // be inherited. Haiku 4.5 must not get Fable's 1M window and 128K ceiling.
      const hash = byokModelHash({ requestUrl: CLAUDE_NATIVE.requestUrl, modelId: m.id, apiKey: CLAUDE_NATIVE.apiKey, displayName: label, endpoint: "", modelType: "anthropic" });
      insert.run(
        hash, order, label, "anthropic", CLAUDE_NATIVE.baseUrl, 0,
        CLAUDE_NATIVE.apiKey, tooltip, m.id, null, "",
        0, "{}",
        1, JSON.stringify(CLAUDE_NATIVE.customHeaders),
        0, "{}",
        facts.contextWindow, facts.maxTokens, facts.maxTokens,
        facts.effort, null, now, now, "Claude", facts.levelsJson,
      );
      added.push(m.id);
    }
    order += 1;
  }
  for (const row of existing) {
    if (!liveIds.has(row.model_id) && !row.hidden) { hide.run(now, row.model_id); hidden.push(row.model_id); }
  }
  return { added, hidden, repaired, renamed };
}

/** "claude-fable-5-2" -> {family:"fable", major:5, minor:2, dated:false}; null for another shape. */
export function parseModelId(id) {
  const m = String(id || "").match(/^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-(\d{8}))?$/);
  if (!m) return null;
  return { family: m[1], major: Number(m[2]), minor: Number(m[3] || 0), dated: Boolean(m[4]) };
}

function publishedLevels(json) {
  try {
    const { levels } = JSON.parse(json);
    return Array.isArray(levels) ? levels : [];
  } catch { return []; }
}

/** The visible picker rows by model id: row hash, display name and the levels the provider publishes. */
export function visibleRowMaps(db) {
  const visible = db.prepare("select model_id, model_hash, display_name, reasoning_levels_json from model_configs where hidden = 0 order by sort_order desc").all();
  const by = (value) => Object.fromEntries(visible.map((row) => [row.model_id, value(row)]));
  return { rows: by((r) => r.model_hash), labels: by((r) => r.display_name), levels: by((r) => publishedLevels(r.reasoning_levels_json)) };
}

/** The snapshot the panel, the goal judge and the Task menu read. */
export function writeSnapshot(file, { models, source, status, error, synced, rows = null, labels = null, levels = null }) {
  // ?91: `rows` (model id -> picker row name) is kept from the last snapshot
  // when this write has none (a dry run, a store that was not there)
  const kept = rows && Object.keys(rows).length ? rows : (readSnapshot(file)?.rows || {});
  // ?99: `labels` (model id -> the picker's display name) is the one source
  // the Task menu uses, so a model never reads an id the owner's UI shows
  // under another name.
  const keptLabels = labels && Object.keys(labels).length ? labels : (readSnapshot(file)?.labels || {});
  const keptLevels = levels && Object.keys(levels).length ? levels : (readSnapshot(file)?.levels || {});
  // Anthropic's own numbers (window, output, levels) win over the family
  // table, which only fills in what the list does not carry (price, thinking shape).
  const published = (m) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== null && v !== undefined));
  const doc = { at: new Date().toISOString(), source, status, error: error || "", models: sortForPicker(models).map((m) => ({ ...factsFor(m.id), ...published(m) })), synced, rows: kept, labels: keptLabels, levels: keptLevels };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonFile(file, doc); // renamed into place: a judge may read it at any moment
  return doc;
}
export function readSnapshot(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/**
 * ?90: the models a chat may name when it starts a subagent, as one line for
 * the Task tool's text: every id Anthropic last listed with its price per
 * million tokens (input/output), strongest family first, then the OpenCode
 * model. From the same snapshot as the picker, so a new model is offered to
 * subagents the day it is offered to the owner. The Task text used to name
 * three models by hand (one of them two generations old) and told the model
 * to set `model` "only when the user names one", so every subagent ran on
 * the parent's model at the parent's effort.
 *
 * The text changes only when the list does (it is part of the cached tool
 * block). No snapshot = the OpenCode model alone; the tool still works.
 */
export const GO_TASK_MODEL = "deepseek-v4.1-flash";
/**
 * §100 2026-11-11: the model's own name. The byok row carried a bridge
 * nickname the model never uses, so the picker, the Task menu and the
 * model's own words disagreed. This is the one label both sides show.
 *
 * 2026-12-08: no longer a hand-typed string. The label comes from
 * `nameFromId` in go-catalog.mjs, the same function that names a picker row
 * when the provider's catalogue cannot be read, so the Task menu and the
 * picker cannot drift apart. The catalogue's own name ("DeepSeek V4.1 Flash
 * 1017") wins in the rows themselves; this constant is the offline fallback
 * the menu text needs.
 */
export const GO_DISPLAY_NAME = goTaskDisplayName();

/** The Task menu's label for the Go model, from the id, never a typed name. */
export function goTaskDisplayName(id = GO_TASK_MODEL) {
  return nameFromId(id);
}

/**
 * ?91: the model string a Task hands to Cursor, in the one form Cursor's
 * subagent card can label truthfully. Cursor prints the card's model line by
 * matching the Task's model string EXACTLY against the picker rows' variant
 * strings (`<row name>[context=<ctx>,reasoning=<effort>]`, built by the proxy's
 * model_catalog.rs) and shows that variant's name ("Haiku 5.5 Low"). A plain
 * id ("claude-haiku-5-5") matched nothing, so Cursor printed its own guess:
 * the owner's card read "Claude Haiku 5.5 High" for a subagent sent at low.
 *
 * The proxy resolves the row name back to the model (it strips the bracket),
 * so the run is the same; the effort still travels by the router's stamp.
 * Unknown model, or an effort the row does not offer: the id is returned as is.
 */
const ROW_EFFORTS = { claude: ["low", "medium", "high", "xhigh", "max"], go: ["off", "low", "high", "max"] };
export function taskVariantModel(snapshotFile, modelId, effort) {
  const id = String(modelId || "").trim();
  if (!id || id.includes("[")) return id;
  const row = readSnapshot(snapshotFile)?.rows?.[id];
  if (!row) return id;
  // §96 2026-11-11: a Go row's variant string is printed raw on the subagent
  // card (live: "T2 scout: catalogue discovery 95bf3354d15daa24[context=1m"),
  // because Cursor does not match it to a picker variant. The plain row hash
  // matches the row and shows its name; the effort still travels by the
  // router's stamp, so the child runs the level the parent picked.
  const level = String(effort || "").trim().toLowerCase();
  if (!/^claude-/.test(id)) {
    // §101 2026-11-11: the comma-free legacy slug (`<row>-1m-<effort>`) is
    // what Cursor's Task card matches, so it prints the row's name AND the
    // effort ("DeepSeek V4.1 Flash Max"). The proxy resolves the 16-hex
    // prefix (handlers.rs legacy_slug_hash); the run is the same row.
    return ROW_EFFORTS.go.includes(level) ? `${row}-1m-${level}` : row;
  }
  if (!ROW_EFFORTS.claude.includes(level)) return id;
  return `${row}[context=1m,reasoning=${level}]`;
}

/**
 * ?92 2026-11-10: what a subagent's Task call actually deploys. The card
 * label and the byok router both read the variant string, not the bare id;
 * the host log used to print only what the parent model asked for, so the one
 * fact the owner asked to audit (model + context + effort as deployed) was
 * missing. `model` is the bare id, `variant` the string Cursor receives,
 * `context`/`effort` the markers from that string.
 */
export function taskDeployment(modelString, fallbackEffort = "") {
  const variant = String(modelString || "").trim();
  const parts = {};
  const at = variant.indexOf("[");
  if (at >= 0 && variant.endsWith("]")) {
    for (const pair of variant.slice(at + 1, -1).split(",")) {
      const [key, value] = pair.split("=");
      if (key && value) parts[key.trim()] = value.trim();
    }
  }
  // §101: the comma-free legacy slug (`<hash>-<context>-<effort>`).
  const slug = /^([0-9a-f]{16})-([0-9a-z]+)-([a-z]+)$/i.exec(variant);
  if (slug) {
    parts.context = slug[2];
    parts.reasoning = slug[3];
  }
  return {
    model: slug ? slug[1] : at >= 0 ? variant.slice(0, at) : variant,
    variant,
    context: parts.context || "",
    effort: parts.reasoning || String(fallbackEffort || "").trim().toLowerCase(),
  };
}
export function taskModelMenu(snapshotFile) {
  const snapshot = readSnapshot(snapshotFile) || {};
  const models = Array.isArray(snapshot.models) ? snapshot.models : [];
  // §99: the label the owner's picker shows, then the id the Task must send.
  // The menu used to list ids only, so a child read a bare id while the UI
  // showed a bridge nickname and told the owner the model did not exist.
  const labels = snapshot.labels && typeof snapshot.labels === "object" ? snapshot.labels : {};
  const label = (m) => labels[m.id] || pickerLabel(m.displayName, m.id);
  const usd = (n) => (Number.isFinite(Number(n)) ? `$${Number(n)}` : "?");
  const rows = sortForPicker(models.filter((m) => m && typeof m.id === "string" && /^claude-/.test(m.id)))
    .map((m) => `${label(m)} (${m.id}; ${usd(m.cost?.input)}/${usd(m.cost?.output)})`);
  // §100: the Go row always carries the model's own name; a stale bridge
  // label must not leak back into the menu. 2026-12-08: the name comes from
  // the picker row the panel last wrote (`snapshot.labels`, which the row sync
  // fills from the provider's catalogue), and the id from GO_TASK_MODEL. A
  // provider rename therefore reaches this menu without a code change.
  const goLabel = labels[GO_TASK_MODEL] || GO_DISPLAY_NAME;
  rows.push(`${goLabel} (${GO_TASK_MODEL}; OpenCode; cheapest)`);
  return rows.join(", ");
}
