/**
 * §61 2026-11-01 — proof: prompt-cache keepalive scheduler
 * (bridge/cache-keepalive.mjs) and its wiring in claude-desktop.mjs.
 * Offline: fake timers + fake send; no network. The live behaviour is
 * proven separately by _probe_s61_keepalive.mjs (max_tokens 0 = full cache
 * read, zero write, zero output) and _probe_s61_refresh.mjs (TTL refresh).
 */
import { readFileSync } from "node:fs";
import { createKeepalive, conversationKey, pingBody, KEEPALIVE_DEFAULTS } from "./cache-keepalive.mjs";

const SRC = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");
const checks = [];
const check = (name, cond) => checks.push({ name, pass: !!cond });

// Fake timer wheel.
function clock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) { const id = { id: ++seq, at: now + ms, fn, unref() {} }; timers.set(id.id, id); return id; },
    clearTimer(t) { if (t) timers.delete(t.id); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.values()].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due.id); now = due.at; due.fn();
        await new Promise((r) => setImmediate(r));
      }
      now = end;
    },
    pending: () => timers.size,
  };
}
const BIG = "h".repeat(120_000);
const conv = (first, extra = []) => ({
  model: "claude-opus-5-5", max_tokens: 64000, stream: true,
  system: [{ type: "text", text: "sys" }],
  messages: [{ role: "user", content: [{ type: "text", text: first }] }, { role: "assistant", content: "ok" }, { role: "user", content: BIG }, ...extra],
});

function setup({ token = "tokA", status = 200, opts = { maxPings: 3 } } = {}) {
  const c = clock();
  const sent = [], logs = [];
  let tok = token, st = status;
  const ka = createKeepalive({
    send: async (body, t) => { sent.push({ body: JSON.parse(body), t }); return { status: typeof st === "function" ? st(sent.length) : st, usage: { cache_read_input_tokens: 1 } }; },
    getToken: () => tok, log: (e) => logs.push(e), opts, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  return { c, ka, sent, logs, setTok: (v) => { tok = v; }, setStatus: (v) => { st = v; } };
}

// --- pure helpers
{
  const b = conv("hello");
  const p = JSON.parse(pingBody(b));
  check("P1: ping body = same body with max_tokens 0 and stream false only",
    p.max_tokens === 0 && p.stream === false && JSON.stringify({ ...p, max_tokens: 64000, stream: true }) === JSON.stringify(b));
  const withMarker = conv("hello");
  withMarker.messages[0].content[0].cache_control = { type: "ephemeral" };
  check("P2: conversation key ignores moving cache_control markers", conversationKey(withMarker) === conversationKey(conv("hello")));
  check("P3: different first prompt -> different key", conversationKey(conv("a")) !== conversationKey(conv("b")));
  check("P4: key stable as the conversation grows", conversationKey(conv("a")) === conversationKey(conv("a", [{ role: "assistant", content: "x" }, { role: "user", content: "y" }])));
  check("P5: keepalive defaults to 2 pings at 240s for prompts >=100k chars",
    KEEPALIVE_DEFAULTS.maxPings === 2 && KEEPALIVE_DEFAULTS.intervalMs === 240_000 && KEEPALIVE_DEFAULTS.intervalMs < 300_000 && KEEPALIVE_DEFAULTS.minPromptChars === 100_000);
}

// --- K pings then stop; interval from request start
{
  const { c, ka, sent } = setup();
  ka.note(conv("a"), { model: "m", token: "tokA", promptChars: 200_000 });
  await c.advance(239_000);
  check("S1: no ping before the interval", sent.length === 0);
  await c.advance(1_000);
  check("S2: first ping at 240s", sent.length === 1 && sent[0].body.max_tokens === 0);
  await c.advance(240_000 * 5);
  check("S3: exactly K=3 pings for one idle conversation, then nothing", sent.length === 3 && c.pending() === 0 && ka.size() === 0);
}

// --- default (no opts) is two pings, then stop
{
  const { c, ka, sent } = setup({ opts: {} });
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  await c.advance(240_000);
  check("S10: first default ping at 240s", sent.length === 1);
  await c.advance(240_000);
  check("S11: exactly two default pings, then the series ends", sent.length === 2 && c.pending() === 0 && ka.size() === 0);
}

// --- a new real request replaces the series (Cursor resend / tool result)
{
  const { c, ka, sent } = setup();
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  await c.advance(200_000);
  ka.note(conv("a", [{ role: "assistant", content: "r" }, { role: "user", content: "next" }]), { token: "tokA", promptChars: 210_000 });
  await c.advance(100_000);
  check("S4: new request for same conversation resets the timer (no ping at old 240s)", sent.length === 0);
  await c.advance(140_000);
  check("S5: ping replays the NEWEST body", sent.length === 1 && sent[0].body.messages.length === 5);
  check("S6: one series per conversation (never two timers)", c.pending() === 1 && ka.size() === 1);
}

// --- small prompts skipped
{
  const { c, ka, sent } = setup();
  ka.note(conv("a"), { token: "tokA", promptChars: 50_000 });
  await c.advance(1_000_000);
  check("S7: prompt below minPromptChars is never pinged", sent.length === 0 && ka.size() === 0);
}

// --- account switch (hop 6)
{
  const { c, ka, sent, setTok, logs } = setup();
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  setTok("tokB");
  await c.advance(240_000);
  check("S8: token changed before ping -> no ping, entry dropped", sent.length === 0 && ka.size() === 0 && logs.some((l) => l.reason === "token-changed"));
}
{
  const { c, ka, sent } = setup();
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  await c.advance(240_000);
  check("S9: ping uses the original request's token", sent.length === 1 && sent[0].t === "tokA");
}

// --- 429 clears everything; repeated failures halt
{
  const { c, ka, sent } = setup({ status: 429 });
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  ka.note(conv("b"), { token: "tokA", promptChars: 200_000 });
  await c.advance(240_000);
  check("S10: 429 on a ping clears all entries (no rate-limit spend)", ka.size() === 0 && c.pending() === 0 && sent.length <= 2);
  check("S11: 429 does not halt (next real request re-arms)", ka.halted() === "");
}
{
  const { c, ka } = setup({ status: 400 });
  for (const k of ["a", "b", "c"]) { ka.note(conv(k), { token: "tokA", promptChars: 200_000 }); }
  await c.advance(240_000);
  check("S12: 3 consecutive non-429 failures halt keepalive", ka.halted() !== "" && ka.size() === 0);
  check("S13: halted keepalive ignores new requests", ka.note(conv("d"), { token: "tokA", promptChars: 200_000 }) === null && ka.size() === 0);
}
{
  const { c, ka, sent } = setup({ status: (n) => (n === 1 ? 500 : 200) });
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  ka.note(conv("b"), { token: "tokA", promptChars: 200_000 });
  await c.advance(240_000);
  check("S14: one failure drops only that conversation; success resets the counter", ka.halted() === "" && ka.size() === 1 && sent.length === 2);
}
{
  const c = clock();
  const ka = createKeepalive({ send: async () => { throw new Error("ECONNRESET"); }, getToken: () => "t", setTimer: c.setTimer, clearTimer: c.clearTimer });
  ka.note(conv("a"), { token: "t", promptChars: 200_000 });
  await c.advance(240_000);
  check("S15: network error is contained (no throw, entry dropped)", ka.size() === 0);
}

// --- bounded memory
{
  const { ka } = setup();
  for (const k of ["a", "b", "c", "d", "e"]) ka.note(conv(k), { token: "tokA", promptChars: 200_000 });
  check("S16: at most maxEntries (3) conversations tracked (LRU)", ka.size() === 3 && !ka.has(conversationKey(conv("a"))) && ka.has(conversationKey(conv("e"))));
}
// --- off switch
{
  const { c, ka, sent } = setup({ opts: { maxPings: 0 } });
  ka.note(conv("a"), { token: "tokA", promptChars: 200_000 });
  await c.advance(1_000_000);
  check("S17: maxPings 0 (CLAUDE_KEEPALIVE_PINGS=0) disables", sent.length === 0);
}

// --- wiring in claude-desktop.mjs
{
  const fn = SRC.slice(SRC.indexOf("async function openApiCompletion("));
  const iOk = fn.indexOf("if (!response.ok || !response.body) {");
  const iNote = fn.indexOf("cacheKeepalive.note(body,");
  check("W1: keepalive armed only after the 2xx check", iOk > 0 && iNote > iOk);
  check("W2: armed via setImmediate inside try (never delays or breaks the turn)",
    // §66c: the entry is tagged with the chat so a revert wipe can forget it.
    /setImmediate\(\(\) => \{\s*try \{ cacheKeepalive\.note\(body, \{ model, effort, token, promptChars, session: sessionId \}\); \} catch \{\}/.test(fn));
  check("W3: ping uses the same betas + Messages endpoint, JSON (non-stream) accept, timeout",
    /async function sendKeepalivePing\(pingJson, token\)[\s\S]{0,700}"anthropic-beta": CLAUDE_CODE_BETAS[\s\S]{0,200}AbortSignal\.timeout\(60_000\)/.test(SRC));
  check("W4: ping usage logged as transport keepalive", /noteWire\(\{ model: ev\.model, effort: ev\.effort, status: ev\.status, transport: "keepalive", usage: ev\.usage, requestId: ev\.requestId \}\)/.test(SRC));
  check("W5: getToken reads the live oauth token (account-switch guard)", /getToken: \(\) => oauthAccess\(\)/.test(SRC));
  check("W6: CLAUDE_KEEPALIVE_PINGS env is the off switch", /process\.env\.CLAUDE_KEEPALIVE_PINGS/.test(SRC));
}

console.log("\n== §61 cache keepalive proof ==");
let pass = 0, fail = 0;
for (const c of checks) { console.log(`  ${c.pass ? "OK  " : "FAIL"} ${c.name}`); if (c.pass) pass += 1; else fail += 1; }
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
