/**
 * The one source for a Go model's name, limits and price: the provider's own
 * `/models` list.
 *
 * Owner 2026-12-08, after reading opencode.ai's comparison pages: "update the
 * naming and never make any models naming or stuff like that stale". A name
 * typed into this repository drifts the moment the provider renames a model
 * (the row used to say "Pi Flash" while Cursor, the Task menu and the model
 * itself disagreed), and a frozen release date goes stale the same way
 * (`deepseek-v4.1-flash` has been the 2026-10-17 checkpoint since that date,
 * and the `/models` entry already calls it "DeepSeek V4.1 Flash 1017").
 *
 * So: fetch the plan's catalogue, take `name`, `limit` and `cost` from it, and
 * derive a readable name from the id only when the network is down. The
 * derivation can never go stale, because it is a function of the id.
 *
 * A catalogue read needs a key, and the key is never printed.
 */

export const GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const GO_ENDPOINT = "/v1/chat/completions";

/** Fifteen minutes. Owner 2026-12-14: when OpenCode moved `deepseek-v4.1-flash`
 * from the 1017 to the 1214 build he expected the picker to follow; six hours
 * of cache meant a release-day rename could sit unseen for most of a working
 * day. The read is one free GET, so 96 a day costs nothing, and the
 * once-a-minute row sync still does not make a network call every minute. */
export const CATALOG_TTL_MS = 15 * 60 * 1000;

/** Brand spellings a plain title-case of the id would get wrong. Fixed words,
 * not model names: "DeepSeek" and "GPT" will not be renamed. */
const BRANDS = {
  deepseek: "DeepSeek",
  gpt: "GPT",
  glm: "GLM",
  hy4: "Hy4",
  minimax: "MiniMax",
  mimo: "MiMo",
  longcat: "LongCat",
  subq: "SubQ",
  ai: "AI",
  hq: "HQ",
};

/**
 * A readable name from a model id, e.g. `deepseek-v4.1-pro` → "DeepSeek V4.1
 * Pro". The fallback when the catalogue is unreachable; it tracks the id, so
 * it cannot go stale.
 */
export function nameFromId(id) {
  const text = String(id || "").trim();
  if (!text) return "";
  const words = text.split(/[\s/_-]+/).filter(Boolean);
  return words
    .map((word) => {
      const brand = BRANDS[word.toLowerCase()];
      if (brand) return brand;
      const [head, ...tail] = word.split(".");
      const headUp = /^v\d/i.test(head) ? head.toUpperCase() : head.charAt(0).toUpperCase() + head.slice(1);
      return [headUp, ...tail].join(".");
    })
    .join(" ");
}

/** The `/models` URL for a base like `…/go/openai/v1` (or a bare host). */
export function catalogUrl(base = GO_BASE_URL) {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  url.search = "";
  return url.toString();
}

/**
 * `{ ok, at, models: Map<id, entry>, why }`. `entry` carries the provider's
 * own words: `name`, `limit.context`, `limit.output`, `cost`, `efforts`,
 * `input` modalities. Never throws; a failed read returns `ok: false` so the
 * caller keeps the labels it already has.
 */
export async function fetchGoCatalog({ base = GO_BASE_URL, key = "", timeoutMs = 15000 } = {}) {
  const empty = { ok: false, at: new Date().toISOString(), models: new Map(), why: "" };
  if (!key) return { ...empty, why: "no key to read the catalogue with" };
  try {
    const r = await fetch(catalogUrl(base), {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { ...empty, why: `catalogue answered HTTP ${r.status}` };
    const body = await r.json();
    const models = new Map();
    for (const m of body?.data || body?.models || []) {
      const id = String(m?.id || "").trim();
      if (!id) continue;
      models.set(id, {
        id,
        name: String(m.name || "").trim(),
        canonicalId: String(m.canonical_id || "").trim(),
        family: String(m.family || "").trim(),
        release: String(m.release_date || "").trim(),
        lastUpdated: String(m.last_updated || "").trim(),
        context: Number(m?.limit?.context) || null,
        output: Number(m?.limit?.output) || null,
        input: Array.isArray(m?.modalities?.input) ? m.modalities.input : [],
        efforts: Array.isArray(m?.capabilities?.reasoning?.effort) ? m.capabilities.reasoning.effort : [],
        reasoningToggle: m?.capabilities?.reasoning?.toggle === true,
        reasoningDefault: m?.capabilities?.reasoning?.default?.type === "effort" ? String(m.capabilities.reasoning.default.value || "") : "",
        cost: m?.cost?.text || null,
        go: m?.go || null,
      });
    }
    // A provider with no models at all is a bad answer; believed, it would
    // hide every row.
    if (!models.size) return { ...empty, why: "catalogue was empty" };
    return { ok: true, at: new Date().toISOString(), models, why: "" };
  } catch (error) {
    return { ...empty, why: `catalogue unreachable: ${String(error?.message || error).slice(0, 120)}` };
  }
}

/** base -> the last read. The row sync reads two bases every minute; one shared
 * slot made each evict the other, so both were fetched every minute. */
const cache = new Map();
/**
 * The catalogue for `base`, remembered for `CATALOG_TTL_MS`. A caller passes
 * the key it already has; a read that fails leaves the last good catalogue in
 * place rather than falling back to a guess, and waits as long as a good one.
 */
export async function goCatalog({ base = GO_BASE_URL, key = "", maxAgeMs = CATALOG_TTL_MS, force = false } = {}) {
  const now = Date.now();
  const held = cache.get(base);
  if (!force && held && now - held.atMs < maxAgeMs) return held.value;
  const read = await fetchGoCatalog({ base, key });
  const value = read.ok || !held ? read : held.value;
  // Without a key nothing was asked, so the first key may ask at once.
  if (key) cache.set(base, { atMs: now, value });
  return value;
}

export function forgetGoCatalog() { cache.clear(); }

/**
 * What the picker calls `id`: the provider's name when the catalogue has one,
 * else a name derived from the id. `kind` only adds the "(Go N)" suffix the
 * second and later accounts carry.
 */
export function goLabel(id, catalog = null, { accountIndex = 0 } = {}) {
  const entry = catalog?.models?.get?.(id) || null;
  const base = entry?.name || nameFromId(id);
  return accountIndex > 0 ? `${base} (Go ${accountIndex + 1})` : base;
}

/** The provider's own limits for `id`, falling back to the caller's defaults. */
export function goLimits(id, catalog = null, { context = null, output = null } = {}) {
  const entry = catalog?.models?.get?.(id) || null;
  return { context: Number(entry?.context) || context, output: Number(entry?.output) || output };
}

/** True when the plan lists `id` (used to hide a row the plan dropped). */
export function isServed(id, catalog = null) {
  if (!catalog) return true; // unknown catalogue proves nothing; keep the row
  if (!catalog.ok) return true;
  return catalog.models.has(id);
}

/** OpenCode's main catalogue. It publishes `reasoning.toggle` for a model the
 * Go catalogue lists without it (read 2026-12-15: `deepseek-v4.1-flash` is
 * `toggle: true` here and has no toggle field on Go). */
export const ZEN_BASE_URL = "https://opencode.ai/inference/v1";

/**
 * The reasoning levels OpenCode publishes for `id`, in the stored form the
 * engine reads (`{"levels":[...],"default":"..."}`), or null when the
 * catalogue lists none. "off" is included only when a catalogue marks the
 * model's reasoning as toggleable; it reaches the wire as `none`.
 */
export function goLevels(id, catalog = null, zen = null) {
  const entry = catalog?.models?.get?.(id) || null;
  if (!entry?.efforts?.length) return null;
  const toggle = entry.reasoningToggle || zen?.models?.get?.(id)?.reasoningToggle === true;
  const levels = [...(toggle ? ["off"] : []), ...entry.efforts.map((e) => String(e).toLowerCase())];
  const doc = { levels };
  const fallback = entry.reasoningDefault || zen?.models?.get?.(id)?.reasoningDefault || "";
  if (fallback && levels.includes(fallback)) doc.default = fallback;
  return JSON.stringify(doc);
}
