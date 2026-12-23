/**
 * Which saved account answers next.
 *
 * off: the account that was selected.
 * order: the next enabled account in rank order that has room.
 * smart: the enabled account with the most room left. Rank breaks ties.
 * A missing percentage is treated as unknown, and an unknown account is
 * used only after the ones we could measure.
 *
 * §179: every usage window is one row of WINDOWS, and every rule below reads
 * that table: an exhausted window holds the account until ITS reset (5-hour,
 * weekly, monthly, Fable), a 100 % whose reset has passed is no longer a
 * measurement, and a scoped window (Fable) counts only for its own model.
 */
export const WINDOWS = Object.freeze([
  { key: "fiveHour", reset: "fiveHourResetsAt" },
  { key: "rolling", reset: "rollingResetsAt" },
  { key: "week", reset: "weekResetsAt" },
  { key: "month", reset: "monthResetsAt" },
  { key: "fable", reset: "fableResetsAt", scope: /fable/i },
]);

export const WINDOW_LABELS = Object.freeze({ fiveHour: "5-hour", rolling: "5-hour", week: "weekly", month: "monthly", fable: "Fable" });

/** The windows that can refuse a turn on `model` (a scoped one only for its model). */
function windowsFor(model = "") {
  return WINDOWS.filter((w) => !w.scope || w.scope.test(String(model || "")));
}

/** One window's reading now: null when unmeasured, or a 100 whose reset has already passed. */
function reading(usage, w, now) {
  const value = Number(usage?.[w.key]);
  if (usage?.[w.key] === null || usage?.[w.key] === undefined || !Number.isFinite(value)) return null;
  if (value >= 100) {
    const reset = Date.parse(String(usage?.[w.reset] || ""));
    if (Number.isFinite(reset) && reset <= now) return null;
  }
  return value;
}

export function tightest(usage, { model = "", now = Date.now() } = {}) {
  if (!usage || typeof usage !== "object") return null;
  const numbers = windowsFor(model).map((w) => reading(usage, w, now)).filter((value) => value !== null);
  if (!numbers.length) return null;
  return Math.max(...numbers);
}

/**
 * §179: the window that is holding the account (at 100 % with its reset still
 * ahead, or no reset named), the one with the LATEST reset when several are:
 * that is when the account can really answer again. "" when none is.
 */
export function exhaustedWindow(usage, { model = "", now = Date.now() } = {}) {
  let best = "";
  let bestReset = -Infinity;
  for (const w of windowsFor(model)) {
    const value = reading(usage, w, now);
    if (value === null || value < 100) continue;
    const reset = Date.parse(String(usage?.[w.reset] || ""));
    const at = Number.isFinite(reset) ? reset : Infinity;
    if (at > bestReset) { best = w.key; bestReset = at; }
  }
  return best;
}

function byRank(a, b) {
  return (Number(a.rank) || 100) - (Number(b.rank) || 100) || String(a.id).localeCompare(String(b.id));
}

/**
 * §74d: an account that hit its limit is "cooling" until `exhaustedUntil`.
 * The mark lives beside the measured usage, not in it: the usage poll used
 * to overwrite the synthetic 100 % a minute later with the endpoint's lagging
 * percent, routing picked the full account again, it failed again, and two
 * accounts alternated every cycle. A poll never clears an unexpired mark.
 * §179: a scoped mark (`exhaustedScope: "fable"`) benches the account only
 * for that model; Opus keeps using it.
 */
export function cooling(row, now = Date.now(), { model = "" } = {}) {
  const until = Date.parse(String(row?.exhaustedUntil || ""));
  if (!Number.isFinite(until) || until <= now) return false;
  const scope = String(row?.exhaustedScope || "");
  if (!scope) return true;
  const w = WINDOWS.find((x) => x.key === scope);
  return w?.scope ? w.scope.test(String(model || "")) : true;
}

/** §74d: the percent routing uses: 100 while cooling, else the tightest window. */
export function effectiveUsed(row, now = Date.now(), { model = "" } = {}) {
  return cooling(row, now, { model }) ? 100 : tightest(row?.usage, { model, now });
}

/**
 * How long a limited account cools. §179: until the reset of the window that
 * is exhausted (the latest one when several are), however far away; else, as
 * §74d did, until the 5-hour reset when it is known and within 5 h; else 15
 * minutes (then the next real request decides again).
 */
export function cooldownUntil(usage, now = Date.now(), { model = "" } = {}) {
  const held = exhaustedWindow(usage, { model, now });
  if (held) {
    const w = WINDOWS.find((x) => x.key === held);
    const reset = Date.parse(String(usage?.[w.reset] || ""));
    if (Number.isFinite(reset) && reset > now) return new Date(reset).toISOString();
  }
  const reset = Date.parse(String(usage?.fiveHourResetsAt || usage?.rollingResetsAt || ""));
  const until = Number.isFinite(reset) && reset > now && reset - now <= 5 * 60 * 60 * 1000 ? reset : now + 15 * 60 * 1000;
  return new Date(until).toISOString();
}

/**
 * §179: `model` decides which windows count (Fable's only for Fable) and `now`
 * which marks and resets have passed. When every enabled row is known to be
 * full for this model, nothing is picked: the caller keeps the account it has
 * and the refusal says when one returns, instead of spending a request on an
 * account already known to be out.
 */
export function pickAccount(rows, mode, { model = "", now = Date.now() } = {}) {
  const ranked = [...(rows || [])].filter((row) => row).sort(byRank);
  if (!ranked.length) return null;
  if (!mode || mode === "off") return ranked.find((row) => row.selected) || ranked[0];
  // §74d: a signed-out login cannot serve a turn on either provider (this
  // filter used to exist only at the Claude call site).
  const enabled = ranked.filter((row) => row.enabled !== false && row.signedOut !== true);
  if (!enabled.length) return null;
  const used = (row) => effectiveUsed(row, now, { model });
  const pool = enabled.filter((row) => {
    const value = used(row);
    return value === null || value < 100;
  });
  if (!pool.length) return null;
  if (mode === "smart") {
    return [...pool].sort((a, b) => {
      const left = used(a);
      const right = used(b);
      if (left === null && right === null) return byRank(a, b);
      if (left === null) return 1;
      if (right === null) return -1;
      return left - right || byRank(a, b);
    })[0];
  }
  return pool[0];
}

export const USAGE_LOOKUP_MS = 8000;

/** A hung usage lookup must not hold the panel. The last percent stays. */
export function usageLookupSignal(ms = USAGE_LOOKUP_MS) {
  return AbortSignal.timeout(ms);
}

/**
 * Is this failure an ACCOUNT limit (switch accounts), not just an error?
 * §74d: the HTTP status decides when there is one. 429 and 402 are limits;
 * any other 4xx/5xx is not, even when its body happens to say "rate limit"
 * (that used to mark a healthy account 100 % on disk). With no status, or a
 * 2xx whose stream carried the error, the text decides, including the
 * canonical error types (rate_limit_error, insufficient_quota) the old
 * pattern missed. Overload ("over capacity", 529) is not an account limit:
 * another account would hit the same overloaded service.
 */
/** §84: the documented Anthropic API-key stop phrases (see limitHit). */
const API_SPEND_LIMIT = /reached your (?:specified |workspace )?api usage limits|credit balance is too low|enforced_spend_limit_reached/i;

export function limitHit(status, text) {
  const code = Number(status) || 0;
  const body = String(text || "");
  if (code === 429 || code === 402) return true;
  // §84: an Anthropic API key can also be stopped without a 429. The Console's
  // own spend limit answers 400 "You have reached your specified API usage
  // limits…" (platform.claude.com/docs/en/api/rate-limits), a key out of
  // credit answers 400 "Your credit balance is too low", and the tier cap
  // carries error_code "enforced_spend_limit_reached". Those exact phrases are
  // the only 4xx texts allowed to count; the §74d rule (a 4xx body that merely
  // says "rate limit" is not an account limit) still holds.
  if (API_SPEND_LIMIT.test(body)) return true;
  if (code >= 400) return false;
  return /usage limit|rate limit|rate_limit_error|too many requests|quota exceeded|insufficient_quota|\b429\b/.test(body.toLowerCase());
}

/**
 * §78b: the account a limit failover may move to, or null. pickAccount falls
 * back to every enabled row when all of them are full (a NEW cook still needs
 * some account), but a failover that lands on a row already cooling only
 * repeats the failed request: live 2026-11-08 11:52Z the one Claude account
 * was retried 4 times (API + website each) before the customer saw anything.
 */
export function nextAccountAfterLimit(rows, mode, failedId, now = Date.now(), { model = "" } = {}) {
  if (!mode || mode === "off") return null;
  const picked = pickAccount((rows || []).filter((row) => row && row.id !== failedId), mode, { model, now });
  if (!picked || picked.id === failedId) return null;
  const used = effectiveUsed(picked, now, { model });
  if (cooling(picked, now, { model }) || (used !== null && used >= 100)) return null;
  return picked;
}

/**
 * §78b: when the limit resets, from whatever the provider said: Anthropic's
 * website body (`"resetsAt":1794142200`, epoch seconds), the OAuth API's
 * `anthropic-ratelimit-unified-5h-reset` header (epoch seconds), a
 * `retry-after` header (seconds from now), an ISO string, or the account row's
 * own cooldown. Returns an ISO string or "".
 */
export function limitResetAt(text, headers = null, fallbackIso = "", now = Date.now()) {
  const get = (name) => {
    if (!headers) return "";
    if (typeof headers.get === "function") return String(headers.get(name) || "");
    return String(headers[name] || "");
  };
  const epoch = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return "";
    const ms = n > 1e12 ? n : n * 1000;
    return ms > now - 60_000 ? new Date(ms).toISOString() : "";
  };
  // §179: the representative claim names the window that refused; its own
  // reset is the answer (a weekly refusal used to cool to the 5-hour reset).
  const claim = get("anthropic-ratelimit-unified-representative-claim");
  const claimed = /seven_day/.test(claim) ? epoch(get("anthropic-ratelimit-unified-7d-reset"))
    : /five_hour/.test(claim) ? epoch(get("anthropic-ratelimit-unified-5h-reset")) : "";
  if (claimed) return claimed;
  const after = Number(get("retry-after"));
  const retryAt = Number.isFinite(after) && after > 0 ? new Date(now + after * 1000).toISOString() : "";
  // A window that still has room did not refuse this request: its reset is
  // hours away, while the provider asked for seconds.
  const used = get("anthropic-ratelimit-unified-5h-utilization");
  if (retryAt && used !== "" && Number(used) < 1) return retryAt;
  const fromHeader = epoch(get("anthropic-ratelimit-unified-5h-reset")) || epoch(get("anthropic-ratelimit-unified-reset"));
  if (fromHeader) return fromHeader;
  if (retryAt) return retryAt;
  const body = String(text || "");
  // §84: an API key stopped by the Console's monthly spend cap answers a 429
  // with no retry-after and no resetsAt; its body says when access returns
  // ("You will regain access on 2026-09-01 at 00:00 UTC."). Without this the
  // row cooled for 15 minutes and routing retried a key that is capped until
  // the month turns.
  const resume = body.match(/(?:regain access|resumes?) on (\d{4}-\d{2}-\d{2})(?: at (\d{2}:\d{2}) UTC)?/i);
  if (resume) {
    const iso = Date.parse(`${resume[1]}T${resume[2] || "00:00"}:00Z`);
    if (Number.isFinite(iso) && iso > now - 60_000) return new Date(iso).toISOString();
  }
  const seconds = body.match(/\\*"resetsAt\\*"\s*:\s*(\d{9,13})/);
  if (seconds) {
    const iso = epoch(seconds[1]);
    if (iso) return iso;
  }
  const iso = body.match(/\\*"(?:resetsAt|resets_at|reset_at)\\*"\s*:\s*\\*"(\d{4}-\d{2}-\d{2}T[^"\\]+)/);
  if (iso && Number.isFinite(Date.parse(iso[1]))) return new Date(Date.parse(iso[1])).toISOString();
  // §86 2026-11-10: a Console key with no credit has no reset; nothing happens
  // until the owner buys credits. The 15-minute cooldown put the dead key back
  // into routing four times an hour (25 refused requests on 2026-11-09). It
  // cools for a day; picking it in the panel again (/control/use) clears the
  // mark, so a key funded a minute later is usable at once.
  if (isUnfundedKey(body)) return new Date(now + UNFUNDED_KEY_COOLDOWN_MS).toISOString();
  const fallback = Date.parse(String(fallbackIso || ""));
  return Number.isFinite(fallback) && fallback > now ? new Date(fallback).toISOString() : "";
}

/**
 * §169: Fable has its own weekly scoped limit on Max/Ultra. When that window
 * is at 100 %, its reset is the correct one; the ordinary 5-hour reset is not
 * what blocked the request and must not be used just because it is nearer.
 */
export function limitResetAtForModel(text, headers = null, fallbackIso = "", { model = "", usage = null, now = Date.now() } = {}) {
  // §179: a scoped window that is full for this model holds the account until its own reset
  const held = /fable/i.test(String(model)) ? exhaustedWindow(usage, { model, now }) : "";
  if (held === "fable") {
    const fableAt = Date.parse(String(usage?.fableResetsAt || ""));
    if (Number.isFinite(fableAt) && fableAt > now) return new Date(fableAt).toISOString();
  }
  return limitResetAt(text, headers, fallbackIso, now);
}

/** §86: Anthropic's exact wording for an API key whose Console balance is empty. */
export const UNFUNDED_KEY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export function isUnfundedKey(text) {
  return /credit balance is too low/i.test(String(text || ""));
}

export const PROVIDER_NAMES = { anthropic: "Claude", "opencode-go": "DeepSeek (OpenCode Go)" };

/**
 * §78b: the one sentence a chat reads when an account limit has nowhere to
 * move. Shared by both routes (the Claude transport writes it into its 429,
 * the slot writes it for a Go cook with no account left). It names the
 * account, the reset time, and what the owner can do; it contains "quota
 * exceeded" on purpose: that is the engine's own non-retryable marker (the removed agent's
 * utils/retry.js NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN), so the cook
 * reports it once instead of retrying a known-full account three more times,
 * and it is a limit to limitHit() so the slot's own failover logic sees it.
 */
export function limitNotice({ provider, label, resetsAt, scope = "", others = 0, othersWithRoom = 0, mode = "order", now = Date.now(), unfunded = false } = {}) {
  const name = PROVIDER_NAMES[provider] || String(provider || "The provider");
  const who = label ? `${name} account "${String(label).slice(0, 60)}"` : `The ${name} account`;
  // §86: an unfunded Console key is not a window that resets; the way out is
  // billing, and the sentence says so (still "quota exceeded" for the engine's stop rule).
  if (unfunded) {
    const other = PROVIDER_NAMES[provider === "anthropic" ? "opencode-go" : "anthropic"];
    const rest = others > 0
      ? `The ${others} other saved ${name} account${others === 1 ? " is" : "s are"} at the limit too: switch to ${other}, or fund the key.`
      : `No other saved ${name} account has room: switch to ${other}, or fund the key.`;
    return `${who} has no API credit left (quota exceeded: "credit balance is too low"). Buy credits in the Anthropic Console (Plans & Billing), then select the key again in the Flash panel. ${rest}`;
  }
  const reset = Date.parse(String(resetsAt || ""));
  let when = "";
  if (Number.isFinite(reset) && reset > now) {
    const minutes = Math.max(1, Math.round((reset - now) / 60_000));
    // A weekly scoped limit can be days away; a bare clock makes that read as
    // if it resets today. Add the date and use days once the wait is long.
    const long = minutes >= 24 * 60;
    const clock = long
      ? new Date(reset).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
      : new Date(reset).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const duration = minutes >= 48 * 60
      ? `${Math.round(minutes / (24 * 60))} days`
      : minutes >= 120 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
    when = `; resets at ${clock}, in ${duration}`;
  }
  const other = PROVIDER_NAMES[provider === "anthropic" ? "opencode-go" : "anthropic"];
  let next;
  if (othersWithRoom > 0 && mode === "off") {
    next = `Routing is off and ${othersWithRoom} other saved ${name} account${othersWithRoom === 1 ? " has" : "s have"} room: pick one in the Flash panel, or set routing to in-order.`;
  } else if (others > 0) {
    next = `The ${others} other saved ${name} account${others === 1 ? " is" : "s are"} at the limit too: switch to ${other} or wait for the reset.`;
  } else {
    next = `No other saved ${name} account has room: add one in the Flash panel, switch to ${other}, or wait for the reset.`;
  }
  return `${who} hit its ${scope ? `${scope} ` : ""}usage limit (quota exceeded${when}). ${next}`;
}

/** §78b: the other saved rows a notice counts: enabled, signed in, and (withRoom) not full. */
export function otherAccounts(rows, failedId, now = Date.now(), { model = "" } = {}) {
  const others = (rows || []).filter((row) => row && row.id !== failedId && row.enabled !== false && row.signedOut !== true);
  const withRoom = others.filter((row) => {
    const used = effectiveUsed(row, now, { model });
    return used === null || used < 100;
  });
  return { others: others.length, othersWithRoom: withRoom.length };
}
