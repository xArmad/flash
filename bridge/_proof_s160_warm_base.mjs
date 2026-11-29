/**
 * §160-§163 2026-11-15 — proof: warm-base scheduler (bridge/warm-base.mjs) and
 * its wiring in claude-desktop.mjs.
 *
 * Offline: fake timers + fake send; no network. The live contract is the same
 * max_tokens:0 cache read already proven by _probe_s61_keepalive.mjs.
 * @proof-kind offline
 */
import { readFileSync } from "node:fs";
import { createWarmBase, warmBody, baseKey, WARM_BASE_DEFAULTS } from "./warm-base.mjs";

const SRC = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");
const checks = [];
const check = (name, cond) => checks.push({ name, pass: !!cond });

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
    now: () => now,
  };
}

const base = (model = "claude-fable-5-2", text = "system") => ({
  model,
  system: [{ type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } }],
  tools: [{ name: "ReadLints", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "1h" } }],
});

function setup({ token = "tokA", status = 200, opts = { minBaseChars: 0, maxEntries: 1 } } = {}) {
  const c = clock();
  const sent = [], logs = [];
  let tok = token, st = status;
  const wb = createWarmBase({
    send: async (body, t) => { sent.push({ body: JSON.parse(body), t }); return { status: typeof st === "function" ? st(sent.length) : st, usage: { cache_read_input_tokens: 1 }, requestId: "req" }; },
    getToken: () => tok,
    log: (e) => logs.push(e),
    opts,
    now: () => c.now(),
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
  });
  return { c, wb, sent, logs, setTok: (v) => { tok = v; }, setStatus: (v) => { st = v; } };
}

// --- pure helpers
{
  const b = base();
  const w = JSON.parse(warmBody(b));
  check("P1: warm body keeps the exact system and tools", JSON.stringify(w.system) === JSON.stringify(b.system) && JSON.stringify(w.tools) === JSON.stringify(b.tools));
  check("P2: max_tokens 0, stream false, one dummy user message",
    w.max_tokens === 0 && w.stream === false && Array.isArray(w.messages) && w.messages.length === 1 && w.messages[0].role === "user");
  check("P3: no thinking or output_config in the ping", !("thinking" in w) && !("output_config" in w));
  check("P4: base key changes with model and bytes", baseKey(base()) !== baseKey(base("claude-opus-5-5")) && baseKey(base()) !== baseKey(base("claude-fable-5-2", "other")));
  check("P5: default 45m (15m inside the 1h TTL), floor 10k, three bases, 60h upper bound",
    WARM_BASE_DEFAULTS.intervalMs === 45 * 60_000 && WARM_BASE_DEFAULTS.intervalMs < 60 * 60_000 && WARM_BASE_DEFAULTS.minBaseChars === 10_000 && WARM_BASE_DEFAULTS.maxEntries === 3 && WARM_BASE_DEFAULTS.maxIdleMs === 60 * 60 * 60_000);
}

// --- 45m cadence, indefinitely
{
  const { c, wb, sent } = setup();
  wb.note({ ...base(), token: "tokA" });
  await c.advance(44 * 60_000);
  check("S1: no warm ping before 45m", sent.length === 0 && wb.size() === 1);
  await c.advance(60_000);
  check("S2: first ping at 45m with max_tokens 0", sent.length === 1 && sent[0].body.max_tokens === 0);
  await c.advance(45 * 60_000);
  check("S3: another ping at 90m; the base stays armed", sent.length === 2 && wb.size() === 1 && c.pending() === 1);
  check("S4: every ping uses the original token", sent.every((s) => s.t === "tokA"));
}

// --- a real request resets the clock; a new base replaces the old one
{
  const { c, wb, sent } = setup();
  wb.note({ ...base(), token: "tokA" });
  await c.advance(30 * 60_000);
  wb.note({ ...base(), token: "tokA" }); // same base, real request at 30m
  await c.advance(15 * 60_000);
  check("S5: a real request resets the 45m timer (no ping at the old 45m)", sent.length === 0);
  await c.advance(30 * 60_000);
  check("S6: ping fires 45m after the latest real request", sent.length === 1);
  wb.note({ ...base("claude-opus-5-5", "new system"), token: "tokA" });
  await c.advance(45 * 60_000);
  check("S7: a changed base replaces the old one and pings the new bytes",
    sent.length === 2 && sent[1].body.model === "claude-opus-5-5" && sent[1].body.system[0].text === "new system");
}

// --- account switch and failures
{
  const { c, wb, sent, setTok, logs } = setup();
  wb.note({ ...base(), token: "tokA" });
  setTok("tokB");
  await c.advance(45 * 60_000);
  check("S8: token changed before the ping -> no ping, entry dropped", sent.length === 0 && wb.size() === 0 && logs.some((l) => l.reason === "token-changed"));
}
{
  const { c, wb, sent } = setup({ status: 429 });
  wb.note({ ...base(), token: "tokA" });
  await c.advance(45 * 60_000);
  check("S9: 429 drops the entry and does not halt", sent.length === 1 && wb.size() === 0 && wb.halted() === "");
}
{
  const { c, wb, sent } = setup({ status: 500 });
  for (let i = 0; i < 3; i += 1) {
    wb.note({ ...base(), token: "tokA" });
    await c.advance(45 * 60_000);
  }
  check("S10: 3 consecutive failures halt warm-base", wb.halted() !== "" && wb.size() === 0 && sent.length === 3);
  check("S11: a halted warm-base ignores new bases", wb.note({ ...base(), token: "tokA" }) === null && wb.size() === 0);
}
{
  const { c, wb, sent } = setup({ status: (n) => (n === 1 ? 500 : 200) });
  wb.note({ ...base(), token: "tokA" });
  await c.advance(45 * 60_000);
  wb.note({ ...base(), token: "tokA" });
  await c.advance(45 * 60_000);
  check("S12: one failure drops only that series; the next base arms normally", sent.length === 2 && wb.size() === 1 && wb.halted() === "");
}
{
  // Use the real 10k floor here (setup() lowers it to 0 for the other cases).
  const { c, wb, sent } = setup({ opts: {} });
  wb.note({ ...base(), token: "tokA", system: [{ type: "text", text: "tiny" }], tools: [] });
  await c.advance(45 * 60_000);
  check("S13: a base below minBaseChars is never pinged", sent.length === 0 && wb.size() === 0);
}
{
  const c = clock();
  const wb = createWarmBase({ send: async () => { throw new Error("ECONNRESET"); }, getToken: () => "t", opts: { minBaseChars: 0 }, setTimer: c.setTimer, clearTimer: c.clearTimer });
  wb.note({ ...base(), token: "t" });
  await c.advance(45 * 60_000);
  check("S14: a network error is contained (no throw, entry dropped)", wb.size() === 0);
}
{
  const { c, wb, sent } = setup({ opts: { minBaseChars: 0, maxEntries: 3 } });
  for (const m of ["m-a", "m-b", "m-c"]) wb.note({ ...base(m), token: "tokA" });
  await c.advance(45 * 60_000);
  check("S15: three model bases are kept and all ping at 45m", sent.length === 3 && new Set(sent.map((s) => s.body.model)).size === 3 && wb.size() === 3);
  wb.note({ ...base("m-d"), token: "tokA" });
  await c.advance(45 * 60_000);
  const last3 = sent.slice(-3).map((s) => s.body.model).sort().join(",");
  check("S16: a fourth base evicts the oldest (LRU), not the newest", wb.size() === 3 && last3 === "m-b,m-c,m-d");
}
{
  const { c, wb, sent } = setup({ opts: { minBaseChars: 0, maxEntries: 3 } });
  wb.note({ ...base("m-a"), token: "tokA" });
  wb.note({ ...base("m-b"), token: "tokA" });
  await c.advance(30 * 60_000);
  wb.note({ ...base("m-a"), token: "tokA" }); // real request on A at 30m
  await c.advance(15 * 60_000);
  check("S17: resetting one base does not reset the other", sent.length === 1 && sent[0].body.model === "m-b");
  await c.advance(30 * 60_000);
  check("S18: the reset base pings at its own 45m, not the other's", sent.length === 2 && sent[1].body.model === "m-a");
}
{
  const { c, wb, sent, setTok } = setup();
  wb.note({ ...base("m-a"), token: "tokA" });
  setTok("tokB");
  wb.note({ ...base("m-a"), token: "tokB" }); // same base, new account
  await c.advance(45 * 60_000);
  check("S19: a real request on a new token replaces the base entry", sent.length === 1 && sent[0].t === "tokB" && wb.size() === 1);
}
{
  const { c, wb, sent, logs } = setup({ opts: { minBaseChars: 0, maxEntries: 1, maxIdleMs: 2 * 60 * 60_000 } });
  wb.note({ ...base(), token: "tokA" });
  await c.advance(135 * 60_000);
  check("S20: an entry idle past maxIdle stops pinging and is dropped", sent.length === 2 && wb.size() === 0 && logs.some((l) => l.reason === "idle"));
}
{
  const { c, wb, sent } = setup({ opts: { minBaseChars: 0, maxEntries: 1, maxIdleMs: 2 * 60 * 60_000 } });
  wb.note({ ...base(), token: "tokA" });
  await c.advance(100 * 60_000);
  wb.note({ ...base(), token: "tokA" });
  await c.advance(45 * 60_000);
  check("S21: a real request resets the idle clock and keeps the base", sent.length === 3 && wb.size() === 1);
}
{
  const { c, wb, sent, logs } = setup({ opts: { minBaseChars: 0, maxEntries: 3 } });
  wb.note({ ...base("claude-fable-5-2"), token: "tokA" });
  wb.note({ ...base("claude-opus-5-5"), token: "tokA" });
  await c.advance(30 * 60 * 60_000);
  check("S22: per-model cap — Fable still warm at 30h, Opus dropped at its 30h break-even",
    wb.size() === 1 && sent.filter((s) => s.body.model === "claude-fable-5-2").length === 40 && logs.some((l) => l.reason === "idle" && l.model === "claude-opus-5-5") && wb.has(baseKey(base("claude-fable-5-2"))));
}

// --- wiring
{
  check("W1: apiRequestBody calls stabilizePrefix before the breakpoint pass",
    SRC.indexOf("stabilizePrefix(body);") > 0 && SRC.indexOf("stabilizePrefix(body);") < SRC.indexOf("const STABLE_TTL"));
  check("W2: warmBase uses the live oauth token and the shared 60s sender",
    /const warmBase = createWarmBase\(\{\s*send: sendKeepalivePing,\s*getToken: \(\) => oauthAccess\(\)/.test(SRC));
  check("W3: warm-base usage is logged as transport warm-base",
    /noteWire\(\{ model: ev\.model, status: ev\.status, transport: "warm-base", usage: ev\.usage, requestId: ev\.requestId \}\)/.test(SRC));
  check("W4: warmBase.note runs after the 2xx check and only for OAuth turns",
    /if \(!apiKey\) setImmediate\(\(\) => \{[\s\S]{0,260}warmBase\.note\(\{ model, token, system: body\.system, tools: body\.tools \}\)/.test(SRC));
  check("W5: the stabilizer import is wired", /import \{ stabilizePrefix \} from "\.\/prefix-stabilizer\.mjs"/.test(SRC));
}

let pass = 0, fail = 0;
console.log("\n== §160 warm-base proof ==");
for (const c of checks) { console.log(`  ${c.pass ? "OK  " : "FAIL"} ${c.name}`); if (c.pass) pass += 1; else fail += 1; }
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
