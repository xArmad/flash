/**
 * §61 2026-11-01 — Prompt-cache keepalive for the Claude Messages API path.
 *
 * Problem (measured, bridge/_token_audit.mjs, 24h to 07:50Z): 10.1% of the
 * cache bill was "cold-gap" rewrites. When the owner pauses more than 5
 * minutes (reading, testing, a long tool run), the 5-minute message cache
 * expires and the next turn rewrites the whole history at 1.25x base input
 * (Opus 5.5: $5/MTok) instead of reading it at 0.05x ($0.20/MTok).
 *
 * Fix: after each successful request, remember its exact body. If the same
 * conversation sends nothing for INTERVAL (240 s), replay that body with
 * `max_tokens: 0`. Anthropic docs ("Pre-warming the cache",
 * platform.claude.com/docs/en/build-with-claude/prompt-caching): max_tokens 0
 * reads the prompt, writes/refreshes the cache at the breakpoints and returns
 * immediately with no output; "the cache is refreshed for no additional cost
 * each time the cached content is used"; the lifetime counts from the START
 * of the request, so the interval is measured from request start and kept
 * well under 300 s.
 *
 * Live proof (_probe_s61_keepalive.mjs, 2026-11-01 07:57Z, Opus 5.5, our
 * OAuth transport + betas + context_management, thinking adaptive / enabled /
 * none): ping -> 200, stop_reason max_tokens, content [], cache_read = full
 * prefix, cache_write 0, output 0. _probe_s61_refresh.mjs proves the TTL
 * refresh against a control body.
 *
 * Simulation on the real wire log (_token_sim_keepalive.mjs): K=2..4 pings
 * net +5..7% of total cache cost; more pings start to lose (owner gone for
 * the night pays every ping). K=3 chosen: covers pauses up to ~17 min, worst
 * case waste per idle conversation is 3 x 0.05 = 0.15 of one prompt read,
 * versus 1.25 for one cold rewrite.
 *
 * Safety (hop map in docs/CHANGES.md §61):
 *   - A ping is not a turn: no the engine, no Cursor stream, no output tokens. Its
 *     response is discarded except for the usage row (transport "keepalive").
 *   - A new real request for the same conversation replaces the entry, so
 *     Cursor resends / tool results never produce a second ping series.
 *   - The token used for the original request must still be the active one
 *     at ping time, else the entry is dropped (account switch: the cache is
 *     per-organization anyway, and a ping must never run on another account).
 *   - 429 clears every entry (do not spend rate limit on pings). Any other
 *     failure drops that entry; 3 failures in a row halt keepalive for the
 *     process lifetime.
 *   - Timers are unref()'d and in-memory: a slot restart drops them.
 *   - Small prompts (< minPromptChars, about 30k tokens) are skipped; their
 *     rewrite is cheap and pings would not pay back.
 *   - §153 turned the old 3-ping default off because the tools/system prefix
 *     carries a 1h TTL. That missed the message breakpoints: they are 5m, and
 *     the 5m clock includes the response's generation time. §159 restores two
 *     pings. On 2026-11-15T00:13:20Z a 313 s turn on 263k tokens expired its
 *     message cache mid-response; the next request wrote 225,173 tokens
 *     ($2.25 list) instead of reading them. A ping is a cache read with no
 *     write and no output, so it does not move the 5-hour write meter.
 *     CLAUDE_KEEPALIVE_PINGS=0 still turns it off.
 */
import { createHash } from "node:crypto";

export const KEEPALIVE_DEFAULTS = Object.freeze({
  intervalMs: 240_000,
  // §159: the tools/system prefix holds a 1h TTL, but the message breakpoints
  // are 5m and the clock includes generation time. Two pings cover a >5m turn.
  maxPings: 2,
  minPromptChars: 100_000,
  maxEntries: 3,
  haltAfterFailures: 3,
});

function withoutCacheControl(key, value) {
  return key === "cache_control" ? undefined : value;
}

/**
 * Conversation identity = model + the first three messages (cache markers
 * removed, because the rolling markers move across early messages while a
 * conversation is short). A collision only means one conversation's ping
 * replaces another's: a lost saving, never a wrong reply.
 */
export function conversationKey(body) {
  const head = Array.isArray(body?.messages) ? body.messages.slice(0, 3) : [];
  return createHash("sha256")
    .update(String(body?.model || ""))
    .update("\0")
    .update(JSON.stringify(head, withoutCacheControl))
    .digest("hex")
    .slice(0, 16);
}

/** The exact request body with only max_tokens and stream changed. */
export function pingBody(body) {
  return JSON.stringify({ ...body, max_tokens: 0, stream: false });
}

export function createKeepalive({ send, getToken, log, opts = {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const o = { ...KEEPALIVE_DEFAULTS, ...opts };
  const entries = new Map();
  let halted = "";
  let failures = 0;

  const drop = (key, e) => {
    const cur = entries.get(key);
    if (!cur || (e && cur !== e)) return;
    if (cur.timer) clearTimer(cur.timer);
    entries.delete(key);
  };

  const arm = (key, e) => {
    e.timer = setTimer(() => { void fire(key, e); }, o.intervalMs);
    if (e.timer && typeof e.timer.unref === "function") e.timer.unref();
  };

  async function fire(key, e) {
    if (entries.get(key) !== e) return;
    if (halted) { drop(key, e); return; }
    if (getToken() !== e.token) {
      log?.({ event: "skip", reason: "token-changed", key, model: e.model });
      drop(key, e);
      return;
    }
    e.pings += 1;
    e.timer = null;
    if (e.pings < o.maxPings) arm(key, e);
    else entries.delete(key);
    let result;
    try {
      result = await send(e.ping, e.token);
    } catch (error) {
      result = { status: 0, error: String(error?.message || error).slice(0, 200) };
    }
    log?.({ event: "ping", key, n: e.pings, model: e.model, effort: e.effort, ...result });
    if (result?.status === 200) { failures = 0; return; }
    drop(key, e);
    if (result?.status === 429) {
      for (const k of [...entries.keys()]) drop(k);
      return;
    }
    failures += 1;
    if (failures >= o.haltAfterFailures) {
      halted = `status ${result?.status ?? "?"}: ${String(result?.error || "").slice(0, 120)}`;
      for (const k of [...entries.keys()]) drop(k);
      log?.({ event: "halt", reason: halted });
    }
  }

  return {
    /**
     * Call after a real request was accepted (2xx). `body` is the exact
     * object that was serialized and sent.
     */
    note(body, { model, effort, token, promptChars, session } = {}) {
      if (halted || !(o.maxPings > 0) || !body || !token) return null;
      const key = conversationKey(body);
      drop(key);
      if (!(Number(promptChars) >= o.minPromptChars)) return key;
      while (entries.size >= o.maxEntries) drop(entries.keys().next().value);
      const e = { ping: pingBody(body), token, model, effort, pings: 0, timer: null, session: session ? String(session) : "" };
      entries.set(key, e);
      arm(key, e);
      return key;
    },
    cancelAll() { for (const k of [...entries.keys()]) drop(k); },
    /**
     * D8 / owner msg 6: a revert or edit replaced this chat's turn. Its pending
     * pings would re-send the old body, which still holds the reverted text.
     * Called by openApiCompletion when the new request's user-turn prefix no
     * longer extends the kept one. Returns how many entries were dropped.
     */
    forget(session) {
      const id = String(session || "");
      if (!id) return 0;
      let n = 0;
      for (const [k, e] of [...entries.entries()]) {
        if (e.session !== id) continue;
        drop(k);
        n += 1;
        try { log?.({ event: "forget", key: k, session: id }); } catch {}
      }
      return n;
    },
    size() { return entries.size; },
    halted() { return halted; },
    has(key) { return entries.has(key); },
  };
}
