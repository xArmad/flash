/**
 * @proof-kind offline
 * @proof-timeout 60000
 * P3-K2 / D8 — a revert or edit cancels pending keepalive replays (owner msg 6).
 *
 * Driven proof, no production seam: the global timer functions are replaced
 * with a fake clock BEFORE `claude-desktop.mjs` is imported, so the transport's
 * own `createKeepalive` (default `setTimer = setTimeout`) runs on that clock.
 * A fake Messages API records every outbound body. We send a turn, let the real
 * keepalive replay it, then send the body Cursor sends after an owner revert
 * (same user-turn index, different text).
 *
 * Assertions are behavioural: which bodies reached the API and the transport's
 * own "keepalive forget" log line. No sockets, no live wire log, no raw text
 * printed.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const results = [];
const check = async (name, run) => {
  try { await run(); results.push({ name, pass: true }); console.log(`PASS ${name}`); }
  catch (error) { results.push({ name, pass: false }); console.log(`FAIL ${name} — ${error?.message || error}`); }
};

// ---- fake clock (must exist before the transport module is evaluated) ------
let now = 0, seq = 0;
const timers = new Map();
const realSetImmediate = setImmediate;
globalThis.setTimeout = (fn, ms = 0) => {
  const id = ++seq;
  timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn });
  return { id, unref() {} };
};
globalThis.clearTimeout = (timer) => { if (timer && timer.id) timers.delete(timer.id); };
const flush = () => new Promise((resolve) => realSetImmediate(resolve));
async function advance(ms) {
  const end = now + ms;
  for (;;) {
    const due = [...timers.values()].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
    if (!due) break;
    timers.delete(due.id);
    now = due.at;
    due.fn();
    await flush();
  }
  now = end;
}

// ---- sandboxed environment ------------------------------------------------
const sandbox = mkdtempSync(join(tmpdir(), "revert-safety-"));
process.env.FLASH_OAUTH_AUTH = join(sandbox, "auth.json");
process.env.FLASH_WIRE_LOG = join(sandbox, "wire.log");
process.env.FLASH_CLAUDE_STATE = join(sandbox, "state.json");
process.env.FLASH_CLAUDE_ACCOUNTS = join(sandbox, "accounts");
process.env.FLASH_ANTHROPIC_BASE = "http://127.0.0.1:1";
process.env.CLAUDE_KEEPALIVE_PINGS = "2";
const fakeToken = "sk-ant-oat-" + "F".repeat(24);
writeFileSync(process.env.FLASH_OAUTH_AUTH, JSON.stringify({ anthropic: { type: "oauth", access: fakeToken, expires: Date.now() + 86_400_000 } }));

// ---- fake Messages API ----------------------------------------------------
const sent = [];
const encoder = new TextEncoder();
globalThis.fetch = async (url, init) => {
  const target = String(url || "");
  if (!target.includes("/v1/messages")) throw new Error("unexpected URL in offline proof");
  const text = String(init?.body || "{}");
  let body;
  try { body = JSON.parse(text); } catch { body = {}; }
  sent.push({ body, text, at: now });
  return new Response(new ReadableStream({ start(c) {
    c.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
    c.close();
  } }), { status: 200, headers: { "content-type": "text/event-stream", "anthropic-request-id": `proof-${sent.length}` } });
};

// The transport logs its own forget event; count it instead of adding a seam.
const stderrLines = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  try { stderrLines.push(String(chunk)); } catch {}
  return realStderrWrite(chunk, ...rest);
};
const forgetsFor = (session) => stderrLines.filter((line) => line.includes("keepalive forget") && line.includes(`session=${session}`)).length;
const isPing = (entry) => entry.body?.max_tokens === 0;
const pingsWith = (needle) => sent.filter((entry) => isPing(entry) && entry.text.includes(needle)).length;

const ICANARY = 240_001; // one keepalive interval (240 s) plus a tick
const BIG = "x".repeat(120_000); // over minPromptChars (100k) so keepalive arms
const bodyFor = (userText, extra = []) => ({
  model: "claude-opus-5-5", max_tokens: 1000, stream: true,
  system: [{ type: "text", text: "sys" }],
  messages: [
    { role: "user", content: [{ type: "text", text: userText }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: BIG },
    ...extra,
  ],
});

const desktop = await import("./claude-desktop.mjs");
const { noteRequest, prefixExtended, userPrefix } = await import("./revert-safety.mjs");

// ---- pure prefix rules ----------------------------------------------------
await check("M0: the revert module exports the frozen surface", () => {
  assert.equal(typeof noteRequest, "function");
  assert.equal(typeof prefixExtended, "function");
  assert.equal(typeof userPrefix, "function");
});
await check("M1: the prefix is a hash chain, never the raw text", () => {
  const chain = userPrefix(bodyFor("SECRET-OWNER-TEXT"));
  assert.ok(chain.length >= 1);
  assert.ok(chain.every((hash) => /^[0-9a-f]{64}$/.test(hash)));
});
await check("M2: a first request never forgets", () =>
  assert.equal(noteRequest("m-s1", bodyFor("first")).forget, false));
await check("M3: an empty prefix is a valid extension baseline", () =>
  assert.equal(prefixExtended([], []), true));
await check("M4: appended tool result + user turn never forgets", () =>
  assert.equal(noteRequest("m-s1", bodyFor("first", [
    { role: "assistant", content: [{ type: "text", text: "tool result" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])).forget, false));
await check("M5: a shorter prefix (turn removed) forgets", () =>
  assert.equal(noteRequest("m-s1", { messages: [] }).forget, true));
await check("M6: the same body retried never forgets", () => {
  const body = bodyFor("retry-me");
  noteRequest("m-s2", body);
  assert.equal(noteRequest("m-s2", body).forget, false);
});
await check("M7: a different session is untouched", () => {
  noteRequest("m-s3", bodyFor("alpha"));
  assert.equal(noteRequest("m-s4", bodyFor("beta")).forget, false);
  assert.equal(noteRequest("m-s3", bodyFor("alpha")).forget, false);
});
await check("M8: unknown / empty session ids never forget", () => {
  assert.equal(noteRequest("", bodyFor("x")).forget, false);
  assert.equal(noteRequest(null, bodyFor("y")).forget, false);
});
await check("M9: the session store is bounded to the keepalive's maxEntries", () => {
  for (let i = 0; i < 40; i += 1) noteRequest(`bounded-${i}`, bodyFor(`t${i}`));
  // The oldest fell out, so an "edit" of it is a first request again.
  assert.equal(noteRequest("bounded-0", bodyFor("t0")).forget, false);
});

// ---- the real transport path ---------------------------------------------
const CANARY_OLD = "REVERT-CANARY-OLD-" + "A".repeat(12);
const CANARY_NEW = "REVERT-CANARY-NEW-" + "B".repeat(12);
const session = "s-revert-proof";

await desktop.openApiCompletion(bodyFor(CANARY_OLD), session);
await flush();
await advance(ICANARY);
await check("T1: before a revert the real keepalive replays the kept body", () => {
  const n = pingsWith(CANARY_OLD);
  assert.ok(n >= 1, `expected at least one ping carrying the kept body, got ${n}`);
});
const pingsBeforeRevert = pingsWith(CANARY_OLD);

// The owner paused and reverted: the new body diverges at the same user index.
await desktop.openApiCompletion(bodyFor(CANARY_NEW), session);
await flush();
await check("T2: the divergent request logs exactly one keepalive forget for its session", () =>
  assert.equal(forgetsFor(session), 1, `forgets=${forgetsFor(session)}`));
await advance(ICANARY * 3);
await check("T3: no ping after the revert carries the reverted body", () =>
  assert.equal(pingsWith(CANARY_OLD), pingsBeforeRevert,
    `old body pings grew from ${pingsBeforeRevert} to ${pingsWith(CANARY_OLD)}`));
await check("T4: the replacement body is the one that keeps its cache warm", () =>
  assert.ok(pingsWith(CANARY_NEW) >= 1));

// Normal growth through the transport must never forget.
const growSession = "s-growth-proof";
const GROWN = "GROWTH-CANARY-" + "C".repeat(12);
await desktop.openApiCompletion(bodyFor(GROWN), growSession);
await flush();
await desktop.openApiCompletion(bodyFor(GROWN, [
  { role: "assistant", content: [{ type: "text", text: "tool result" }] },
  { role: "user", content: [{ type: "text", text: "continue" }] },
]), growSession);
await flush();
await advance(ICANARY);
await check("T5: normal growth never forgets", () => assert.equal(forgetsFor(growSession), 0));

// A revert in one chat must not cancel another chat's pending ping.
const otherSession = "s-other-proof";
const OTHER = "OTHER-CANARY-" + "D".repeat(12);
await desktop.openApiCompletion(bodyFor(OTHER), otherSession);
await flush();
await desktop.openApiCompletion(bodyFor(GROWN + "-2"), growSession);
await flush();
await advance(ICANARY);
await check("T6: another session is never forgotten by this chat's revert", () =>
  assert.equal(forgetsFor(otherSession), 0));
await check("T6a: the other session's pending ping still reaches the API", () =>
  assert.ok(pingsWith(OTHER) >= 1, `other pings=${pingsWith(OTHER)}`));

// ---- cancelAll is untouched ----------------------------------------------
const keepalive = await import("./cache-keepalive.mjs");
await check("T7: cancelAll still cancels every pending ping", async () => {
  const SENTINEL = "CANCEL-CANARY-" + "Z".repeat(12);
  const local = [];
  const ka = keepalive.createKeepalive({
    send: async (pingJson) => { local.push(pingJson); return { status: 200 }; },
    getToken: () => fakeToken,
    log: () => {},
    opts: { intervalMs: 5, maxPings: 2 },
  });
  ka.note(bodyFor(SENTINEL), { model: "m", token: fakeToken, promptChars: BIG.length, session: "s-cancel" });
  ka.cancelAll();
  await advance(20);
  assert.equal(local.filter((json) => json.includes(SENTINEL)).length, 0);
});

const pass = results.filter((r) => r.pass).length;
console.log(`\n_revert_safety: ${pass}/${results.length} passed`);
try { process.stderr.write = realStderrWrite; } catch {}
try { rmSync(sandbox, { recursive: true, force: true }); } catch {}
process.exit(pass === results.length ? 0 : 1);
