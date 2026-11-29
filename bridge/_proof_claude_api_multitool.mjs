/**
 * Prove the Messages API path survives a full tool-call round trip through
 * the live claude-desktop transport on 127.0.0.1:8771.
 *
 * Turn 1: user asks "double a number", tool { get_number } is advertised.
 *   Expect: content_block_start -> tool_use (name=get_number), input_json_delta,
 *   stop_reason=tool_use.
 * Turn 2: resend the whole history plus a tool_result (value=7) and let the
 *   model finish.
 *   Expect: a text answer that mentions 14, stop_reason=end_turn (or any
 *   non-error terminal), input_tokens > 0 so the context meter moves.
 *
 * Stateless by design: the API path's remember() is a no-op; both turns
 * carry the whole history in the body, which is what makes caching work.
 */
import { setTimeout as sleep } from "node:timers/promises";

const URL = "http://127.0.0.1:8771/v1/messages";
const MODEL = process.env.FLASH_CLAUDE_MODEL || "claude-sonnet-5-5";

const TOOLS = [{
  name: "get_number",
  description: "Return a secret number the user is thinking of.",
  input_schema: { type: "object", properties: {}, additionalProperties: false },
}];

async function stream(body) {
  const res = await fetch(URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    return { status: res.status, error: (await res.text().catch(() => "")).slice(0, 300) };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events = [];
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try { events.push(JSON.parse(data)); } catch { /* ignore */ }
    }
    if (events.some((event) => event.type === "message_stop")) break;
  }
  await reader.cancel().catch(() => {});
  return { status: res.status, events };
}

function pickToolUse(events) {
  const start = events.find((event) => event.type === "content_block_start" && event.content_block?.type === "tool_use");
  if (!start) return null;
  const index = start.index;
  const name = start.content_block.name;
  const id = start.content_block.id;
  let input = "";
  for (const event of events) {
    if (event.type === "content_block_delta" && event.index === index && event.delta?.type === "input_json_delta") {
      input += event.delta.partial_json || "";
    }
  }
  let parsed = {};
  try { parsed = input ? JSON.parse(input) : {}; } catch { parsed = { raw: input }; }
  return { id, name, input: parsed };
}

function finalText(events) {
  const parts = [];
  const indexes = new Set(
    events
      .filter((event) => event.type === "content_block_start" && event.content_block?.type === "text")
      .map((event) => event.index),
  );
  for (const event of events) {
    if (event.type !== "content_block_delta") continue;
    if (!indexes.has(event.index)) continue;
    if (event.delta?.type === "text_delta") parts.push(event.delta.text || "");
  }
  return parts.join("");
}

function stopReason(events) {
  const last = events.slice().reverse().find((event) => event.type === "message_delta" && event.delta?.stop_reason);
  return last?.delta?.stop_reason || null;
}

function reportedInputTokens(events) {
  const start = events.find((event) => event.type === "message_start");
  return Number(start?.message?.usage?.input_tokens) || 0;
}

const turn1Body = {
  model: MODEL,
  max_tokens: 200,
  tools: TOOLS,
  messages: [{
    role: "user",
    content: "Call get_number with no arguments to find a secret value, then wait for its result.",
  }],
};

const turn1 = await stream(turn1Body);
if (turn1.status !== 200) {
  console.log(JSON.stringify({ step: "turn1", status: turn1.status, error: turn1.error || null }));
  process.exitCode = 1;
}
const toolUse = turn1.status === 200 ? pickToolUse(turn1.events || []) : null;
const stop1 = turn1.status === 200 ? stopReason(turn1.events || []) : null;
const tokens1 = turn1.status === 200 ? reportedInputTokens(turn1.events || []) : 0;

if (!toolUse || toolUse.name !== "get_number") {
  console.log(JSON.stringify({ step: "turn1", status: turn1.status, stop: stop1, tokens: tokens1, toolUse, note: "expected tool_use get_number" }));
  process.exitCode = 1;
}

await sleep(250);

const turn2Body = {
  model: MODEL,
  max_tokens: 200,
  tools: TOOLS,
  messages: [
    { role: "user", content: "Call get_number with no arguments to find a secret value, then double it and reply with the doubled value." },
    { role: "assistant", content: [
      { type: "text", text: "Checking the secret number." },
      { type: "tool_use", id: toolUse?.id || "toolu_fake", name: "get_number", input: toolUse?.input || {} },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: toolUse?.id || "toolu_fake", content: "7" },
    ] },
  ],
};

const turn2 = await stream(turn2Body);
const text2 = turn2.status === 200 ? finalText(turn2.events || []) : "";
const stop2 = turn2.status === 200 ? stopReason(turn2.events || []) : null;
const tokens2 = turn2.status === 200 ? reportedInputTokens(turn2.events || []) : 0;
const mentions14 = /\b14\b/.test(text2);

const summary = {
  turn1: { status: turn1.status, stop: stop1, inputTokens: tokens1, toolName: toolUse?.name || null, toolId: toolUse?.id || null },
  turn2: { status: turn2.status, stop: stop2, inputTokens: tokens2, mentions14, textPreview: text2.replace(/\s+/g, " ").slice(0, 180) },
  ok: turn1.status === 200 && turn2.status === 200 && toolUse?.name === "get_number" && mentions14 && tokens1 > 0 && tokens2 > 0,
};
console.log(JSON.stringify(summary, null, 2));
process.exitCode = summary.ok ? 0 : 1;
