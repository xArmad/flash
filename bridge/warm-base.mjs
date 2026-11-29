/**
 * §160 2026-11-15 — keep the shared tools/system prefix warm across chats.
 *
 * Every new Cursor conversation starts with the same ~38k-token tools+system
 * block. The byok store shows 30 first-turn cold writes in the last week
 * (1.04M write tokens): each new chat writes that base again because the last
 * chat that used it ended more than 5 minutes ago. The message prefix is
 * chat-specific, but the base is not.
 *
 * A real request writes the base at 1h TTL (Pass 1/2 of apiRequestBody mark
 * tools[last] and system[last]). This module replays that shaped base with
 * `max_tokens: 0` every 45 minutes: Anthropic reads (and so refreshes) the
 * cached tools+system prefix, writes nothing and returns no output. The 1h
 * clock starts at the request, so 45 minutes leaves 15 minutes of slack.
 *
 * §161: keep the three most recent bases, not one. Cursor writes the model
 * name into its own system prompt (`Opus 5`, `Fable 5`, `Sonnet 5`, ...), so
 * each model has a distinct base; one slot meant a model switch cold-wrote
 * the base. The store has five such bases; the top three cover the chats the
 * owner actually runs. Each entry has its own timer; a real request resets
 * only its own base. The least-recently-used base is evicted when a fourth
 * arrives. Three 45m series cost ~96 38k-token reads/day (fractions of a
 * cent); one avoided 38k write pays for dozens.
 *
 * §162 introduced a flat 30h idle guard. §163 replaces it with the model's
 * measured break-even: the 14:32Z cold turn wrote 39,368 tokens at the 1h rate
 * ($0.63 on Fable 5.2). At $0.2/M reads a 39k ping is $0.0076, so that write
 * pays for 80 pings (60h); Opus 5.5's $8/M 1h write is 40 pings (30h), Haiku
 * 5.5's $0.2/M is 20 (15h). Each entry computes its cap from `factsFor`; 60h
 * is the upper bound for an unknown model. Active chats reset the clock, so
 * the cap never fires mid-conversation.
 *
 * The ping body carries the exact shaped `system` and `tools`, and a single
 * dummy user message after the last system marker. The cache breakpoint is on
 * the system block, so the dummy message is outside the entry; a later real
 * chat's different first message still hits the base.
 *
 * Safety mirrors cache-keepalive.mjs:
 *   - the token that wrote a base must still be active, else that entry is
 *     dropped (a cache is per organization); a token change replaces it;
 *   - 429 drops every entry (do not spend rate limit on pings); any other
 *     failure drops that entry; 3 consecutive failures halt warm-base;
 *   - pings are reads with no output, so they do not move the 5h write meter;
 *   - timers are unref()'d and in-memory.
 */
import { createHash } from "node:crypto";
import { factsFor } from "./claude-models.mjs";

export const WARM_BASE_DEFAULTS = Object.freeze({
  intervalMs: 45 * 60_000,
  minBaseChars: 10_000,
  maxEntries: 3,
  maxIdleMs: 60 * 60 * 60_000,
  haltAfterFailures: 3,
});

/** Identity of the cached prefix: model + the exact shaped system and tools. */
export function baseKey({ model, system, tools } = {}) {
  return createHash("sha256")
    .update(String(model || ""))
    .update("\0")
    .update(JSON.stringify(system || []))
    .update("\0")
    .update(JSON.stringify(tools || []))
    .digest("hex")
    .slice(0, 16);
}

/**
 * The exact pre-warm request: the same model/system/tools, no thinking or
 * output_config, max_tokens 0, and a one-token user message after the last
 * cache breakpoint. `stream: false` returns one JSON response.
 */
export function warmBody(base) {
  return JSON.stringify({
    model: base.model,
    max_tokens: 0,
    stream: false,
    system: base.system,
    tools: base.tools,
    messages: [{ role: "user", content: [{ type: "text", text: "." }] }],
  });
}

export function createWarmBase({ send, getToken, log, opts = {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const o = { ...WARM_BASE_DEFAULTS, ...opts };
  const entries = new Map();
  let halted = "";
  let failures = 0;

  const drop = (key, reason) => {
    const e = entries.get(key);
    if (!e) return;
    if (e.timer) clearTimer(e.timer);
    entries.delete(key);
    if (reason) log?.({ event: "drop", reason, key, model: e.model });
  };

  const dropAll = (reason) => {
    for (const key of [...entries.keys()]) drop(key, reason);
  };

  // §163: an entry earns its keep only while its pings cost less than one 1h
  // base write for that model. Fable 5.2 writes at $16/M and reads at $0.2/M
  // (80 pings, 60h); Opus 5.5 writes at $8/M (40, 30h); Haiku 5.5 at $0.2/M
  // (20, 15h). `maxIdleMs` is the upper bound for an unknown model.
  const idleLimit = (model) => {
    const rates = factsFor(String(model || "")).cost;
    if (!rates || !(rates.cacheRead > 0)) return o.maxIdleMs;
    const write = rates.cacheWrite1h ?? rates.input * 2;
    if (!(write > 0)) return o.maxIdleMs;
    return Math.min(o.maxIdleMs, (write / rates.cacheRead) * o.intervalMs);
  };

  const arm = (key, e) => {
    // One timer per entry. A real request can reset it while a ping is in
    // flight; clearing here prevents a second timer from the ping's 200.
    if (e.timer) clearTimer(e.timer);
    e.timer = setTimer(() => { void fire(key, e); }, o.intervalMs);
    if (e.timer && typeof e.timer.unref === "function") e.timer.unref();
  };

  async function fire(key, e) {
    if (entries.get(key) !== e) return;
    if (halted) { drop(key, "halted"); return; }
    if (getToken() !== e.token) { drop(key, "token-changed"); return; }
    e.timer = null;
    if (now() - e.lastRealAt >= e.idleMs) { drop(key, "idle"); return; }
    let result;
    try {
      result = await send(warmBody(e), e.token);
    } catch (error) {
      result = { status: 0, error: String(error?.message || error).slice(0, 200) };
    }
    log?.({ event: "warm", key, model: e.model, status: result?.status, usage: result?.usage, requestId: result?.requestId, error: result?.error });
    if (result?.status === 200) {
      failures = 0;
      if (entries.get(key) === e) arm(key, e);
      return;
    }
    if (entries.get(key) === e) drop(key);
    if (result?.status === 429) {
      // A ping must never spend the rate limit the user's next turn needs.
      dropAll("rate-limited");
      return;
    }
    failures += 1;
    if (failures >= o.haltAfterFailures) {
      halted = `status ${result?.status ?? "?"}: ${String(result?.error || "").slice(0, 120)}`;
      dropAll("halted");
      log?.({ event: "halt", reason: halted });
    }
  }

  return {
    /**
     * Call after a 2xx API response with the final shaped body. A new base is
     * added (evicting the LRU when full); the same base resets only its own
     * 45-minute timer because the real request just refreshed that cache.
     */
    note({ model, system, tools, token } = {}) {
      if (halted || !token || !Array.isArray(system) || !Array.isArray(tools)) return null;
      if (!(o.maxEntries > 0)) return null;
      const key = baseKey({ model, system, tools });
      const chars = JSON.stringify(system).length + JSON.stringify(tools).length;
      if (!(chars >= o.minBaseChars)) { drop(key); return null; }
      let existing = entries.get(key);
      if (existing && existing.token !== token) {
        // A cache is per organization. A new account's base is a new entry;
        // the old in-flight ping must not arm or drop the new one.
        drop(key);
        existing = null;
      }
      if (existing) {
        existing.token = token;
        existing.lastRealAt = now();
        existing.idleMs = idleLimit(model);
        // Refresh LRU position without dropping the entry.
        entries.delete(key);
        entries.set(key, existing);
        arm(key, existing);
        return key;
      }
      while (entries.size >= o.maxEntries) drop(entries.keys().next().value);
      const e = { key, model, system, tools, token, lastRealAt: now(), idleMs: idleLimit(model), timer: null };
      entries.set(key, e);
      arm(key, e);
      return key;
    },
    cancel() { dropAll("cancelled"); },
    size() { return entries.size; },
    halted() { return halted; },
    has(key) { return entries.has(key); },
  };
}
