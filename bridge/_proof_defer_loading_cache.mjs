/**
 * §37 2026-10-30 — proof: `apiRequestBody` must never emit a tool that has
 * BOTH `defer_loading: true` AND `cache_control`. Anthropic refuses the
 * combination with HTTP 400 "Tools with defer_loading cannot use prompt
 * caching", which cascades into "No active the engine turn for this session" on
 * every subsequent tool call because the parent agent's conversation
 * state can't advance past the refusal.
 *
 * Four the engine-input shapes:
 *   A) the engine marks `deferred-placeholder` with cache_control (the live case
 *      from flash-slot.log 2026-10-30 ~17:03). Pass 1 must STRIP it.
 *   B) the engine marks a regular tool with cache_control. Pass 1 must UPGRADE to 1h.
 *   C) the engine marks a deferred tool AND a regular tool. Deferred gets stripped,
 *      regular gets upgraded to 1h.
 *   D) Last tool in body.tools is deferred, no cache_control anywhere. Pass 2
 *      must SKIP the deferred tool and place the stable 1h marker on the
 *      previous user-defined tool (if any), or on nothing (if only deferred
 *      tools exist).
 */
import * as mod from "./claude-desktop.mjs";

const seen = { body: null };
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/v1/messages")) {
    seen.body = init?.body ? JSON.parse(init.body) : null;
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { id: "t", type: "message", role: "assistant", content: [], model: "t", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`));
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  throw new Error("unexpected url " + url);
};

const baseSystem = "You are Claude Code, Anthropic's official CLI for Claude.";
const baseMessages = () => ([
  { role: "user", content: [{ type: "text", text: "hi" }] },
  { role: "assistant", content: [{ type: "text", text: "ok" }] },
  { role: "user", content: [{ type: "text", text: "again" }] },
]);
const regularTool = (name) => ({ name, description: "x", input_schema: { type: "object", properties: {} } });
const deferredTool = (name) => ({ ...regularTool(name), defer_loading: true });

async function run(name, body) {
  seen.body = null;
  try { await mod.openCompletion(body, "", null); } catch { /* fake stream closes */ }
  console.log(`\n== ${name} ==`);
  const got = (seen.body?.tools || []).map((t, i) => ({
    i,
    name: t.name,
    defer_loading: t.defer_loading === true ? true : undefined,
    cache_control: t.cache_control ? `${t.cache_control.type}/${t.cache_control.ttl || "5m"}` : null,
  }));
  console.log(JSON.stringify(got, null, 2));
  return got;
}

const A = await run("A) deferred tool with 5m marker (live case)", {
  model: "claude-opus-4-7", max_tokens: 50, system: baseSystem, messages: baseMessages(),
  tools: [{ ...deferredTool("__pi_deferred_placeholder__"), cache_control: { type: "ephemeral" } }],
});

const B = await run("B) regular tool with 5m marker", {
  model: "claude-opus-4-7", max_tokens: 50, system: baseSystem, messages: baseMessages(),
  tools: [{ ...regularTool("Grep"), cache_control: { type: "ephemeral" } }],
});

const C = await run("C) deferred + regular, both marked", {
  model: "claude-opus-4-7", max_tokens: 50, system: baseSystem, messages: baseMessages(),
  tools: [
    { ...deferredTool("__pi_deferred_placeholder__"), cache_control: { type: "ephemeral" } },
    { ...regularTool("Grep"), cache_control: { type: "ephemeral" } },
  ],
});

const D = await run("D) deferred is last tool, no markers (Pass 2 must skip it)", {
  model: "claude-opus-4-7", max_tokens: 50, system: baseSystem, messages: baseMessages(),
  tools: [regularTool("Grep"), deferredTool("__pi_deferred_placeholder__")],
});

// Also exercise: only deferred tools (no user-defined fallback).
const E = await run("E) only deferred tools", {
  model: "claude-opus-4-7", max_tokens: 50, system: baseSystem, messages: baseMessages(),
  tools: [deferredTool("__pi_deferred_placeholder__")],
});

const checks = [
  ["A deferred: cache_control STRIPPED", A[0]?.cache_control === null && A[0]?.defer_loading === true],
  ["B regular: cache_control UPGRADED to 1h", B[0]?.cache_control === "ephemeral/1h"],
  ["C deferred: cache_control STRIPPED", C[0]?.cache_control === null && C[0]?.defer_loading === true],
  ["C regular: cache_control UPGRADED to 1h", C[1]?.cache_control === "ephemeral/1h"],
  ["D regular: Pass 2 added 1h marker", D[0]?.cache_control === "ephemeral/1h"],
  ["D deferred: still no cache_control", D[1]?.cache_control === null && D[1]?.defer_loading === true],
  ["E only deferred: no cache_control added anywhere on tools", E.every(t => t.cache_control === null)],
  ["A/C/D/E: NEVER emit a tool with BOTH defer_loading AND cache_control", [A, C, D, E].every(group => group.every(t => !(t.defer_loading === true && t.cache_control)))],
];
console.log("\n== Summary ==");
let pass = 0, fail = 0;
for (const [name, ok] of checks) { console.log(`${ok ? "  OK  " : "FAIL  "} ${name}`); ok ? pass++ : fail++; }
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
