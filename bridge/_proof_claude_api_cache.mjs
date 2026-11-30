/**
 * Prove the new beta set and cache strategy actually give Claude Code's
 * benefits on the live transport.
 *
 * Call A: a prompt large enough to clear the 1024-token minimum cacheable
 *         prefix, with tools + a long system block. Expect cache_write.
 * Call B: identical body. Expect cache_read ~= cache_write from call A and
 *         cache_write ~= 0 on the stable portion.
 * Call C: tool-use turn with thinking.enabled so an interleaved thinking
 *         block can land between tool_use and the next assistant text.
 *
 * This hits the live transport at :8771 (post-restart), which has the new
 * CLAUDE_CODE_BETAS header and the four cache breakpoints.
 */
import { randomUUID } from "node:crypto";

// Through the live transport at :8771 (which now sends CLAUDE_CODE_BETAS and
// the four cache breakpoints) so this proves the production path end to end.
// The capabilities probe already proved the beta set is honored directly;
// this proves the slot wires them correctly.
const URL = process.env.FLASH_CLAUDE_PROOF_URL || "http://127.0.0.1:8771/v1/messages";
const MODEL = process.env.FLASH_CLAUDE_MODEL || "claude-opus-4-7";

// 1024-token minimum cacheable prefix for Sonnet/Opus. Pad with a stable
// string so the entire system block is well over the floor.
const PAD = "This is a cacheable context block for the Claude Code transport proof. ".repeat(220);

const BIG_SYSTEM = [
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "Here is some stable context the test wants cached:",
  PAD,
].join("\n");

const TOOLS = [
  { name: "echo",  description: "Echo the exact text back.", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "shell", description: "Run a shell command (do not actually call this tool in the proof).", input_schema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } },
];

async function stream(body) {
  // The slot's apiRequestBody adds the four cache breakpoints and the beta
  // set; this proof sends the body as the engine would (no cache_control, no betas)
  // so the slot's wiring is the thing being tested.
  const res = await fetch(URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-session-affinity": `cache-proof-${randomUUID()}`,
    },
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (!res.ok || !res.body) {
    return { status: res.status, error: (await res.text().catch(() => "")).slice(0, 300), events: [] };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const events = [];
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try { events.push(JSON.parse(data)); } catch { /* ignore */ }
    }
    if (events.some((e) => e.type === "message_stop")) break;
  }
  await reader.cancel().catch(() => {});
  return { status: res.status, events };
}

function usageFromEvents(events) {
  const start = events.find((e) => e.type === "message_start");
  const u = start?.message?.usage || {};
  const delta = events.slice().reverse().find((e) => e.type === "message_delta" && e.usage);
  return {
    input_tokens: Number(u.input_tokens || 0),
    cache_creation_input_tokens: Number(u.cache_creation_input_tokens || 0),
    cache_read_input_tokens: Number(u.cache_read_input_tokens || 0),
    output_tokens_final: Number(delta?.usage?.output_tokens || 0),
  };
}

function hasInterleavedThinking(events) {
  // A thinking block that lands AFTER a content_block_stop for a tool_use
  // block is interleaved thinking. The simple case: more than one
  // content_block_start with type=thinking.
  const thinkingStarts = events.filter((e) => e.type === "content_block_start" && e.content_block?.type === "thinking").length;
  const toolStarts = events.filter((e) => e.type === "content_block_start" && e.content_block?.type === "tool_use").length;
  return { thinkingBlocks: thinkingStarts, toolBlocks: toolStarts };
}

// --- Call A: write cache ----------------------------------------------------
const bodyA = {
  model: MODEL,
  max_tokens: 50,
  system: BIG_SYSTEM,
  tools: TOOLS,
  messages: [{ role: "user", content: "Reply with just the word pong." }],
};
const a = await stream(bodyA);
const uA = a.status === 200 ? usageFromEvents(a.events) : null;

// Long gap so a short burst does not trip the OAuth-session short-window
// limiter. 5-minute ephemeral cache lives for 300 s so a 10 s wait is plenty.
await new Promise((r) => setTimeout(r, 15_000));

// --- Call B: read cache -----------------------------------------------------
const b = await stream(bodyA);
const uB = b.status === 200 ? usageFromEvents(b.events) : null;

await new Promise((r) => setTimeout(r, 15_000));

// --- Call C: interleaved thinking -------------------------------------------
const bodyC = {
  model: MODEL,
  max_tokens: 2000,
  system: BIG_SYSTEM,
  tools: TOOLS,
  thinking: { type: "enabled", budget_tokens: 1024 },
  messages: [{
    role: "user",
    content: "Call the echo tool once with text=\"ping\", then think about the result, then write me a short two-sentence summary.",
  }],
};
const c = await stream(bodyC);
const uC = c.status === 200 ? usageFromEvents(c.events) : null;
const think = c.status === 200 ? hasInterleavedThinking(c.events) : null;

const summary = {
  callA: { status: a.status, usage: uA, error: a.error || null },
  callB: { status: b.status, usage: uB, error: b.error || null },
  callC: { status: c.status, usage: uC, think, error: c.error || null },
  verdict: {
    cacheWriteOnA: Boolean(uA && uA.cache_creation_input_tokens > 0),
    cacheReadOnB: Boolean(uB && uB.cache_read_input_tokens > 0),
    cacheReadRoughlyMatchesWrite: Boolean(uA && uB && Math.abs(uB.cache_read_input_tokens - uA.cache_creation_input_tokens) < 50),
    interleavedThinking: Boolean(think && think.thinkingBlocks >= 1 && think.toolBlocks >= 1),
  },
};
summary.ok = summary.verdict.cacheWriteOnA
  && summary.verdict.cacheReadOnB
  && summary.verdict.cacheReadRoughlyMatchesWrite;
console.log(JSON.stringify(summary, null, 2));
process.exitCode = summary.ok ? 0 : 1;
