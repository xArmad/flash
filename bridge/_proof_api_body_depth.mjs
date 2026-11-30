/**
 * Does apiRequestBody preserve the fancy content types the engine sends? Specifically:
 *   - thinking + signature blocks on prior assistant turns (needed for
 *     interleaved thinking to validate on continuation)
 *   - image content blocks on user turns (Cursor sends images; we must not
 *     drop them)
 *   - tool_use with correct keys (name, id, input)
 *   - the engine's "toolCall" alias → does it reach the API as "toolCall" (which
 *     Anthropic may 400) or get rewritten to "tool_use"?
 */
import * as mod from "./claude-desktop.mjs";

const seen = { headers: null, body: null };
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/v1/messages")) {
    seen.headers = init?.headers;
    seen.body = init?.body ? JSON.parse(init.body) : null;
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { id: "test", type: "message", role: "assistant", content: [], model: "test", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`));
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  throw new Error("unexpected url " + url);
};

// the engine/Cursor-shaped body: tools and system ALREADY carry cache_control markers
// with the default 5-min TTL (no explicit ttl field). This mirrors live
// traffic. The transport must UPGRADE them to 1h, not skip them.
const anthropicBody = {
  model: "claude-opus-4-7",
  max_tokens: 50,
  system: [
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
  ],
  tools: [{ name: "echo", description: "e", input_schema: { type: "object", properties: { t: { type: "string" } }, required: ["t"] }, cache_control: { type: "ephemeral" } }],
  messages: [
    { role: "user", content: [
      { type: "text", text: "look at this screenshot" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" } },
    ] },
    { role: "assistant", content: [
      { type: "thinking", thinking: "User sent a picture. Let me analyze it.", signature: "fake_signature_blob_abc123" },
      { type: "tool_use", id: "toolu_1", name: "echo", input: { t: "image received" } },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_1", content: "ok" },
    ] },
    // the engine might save this shape instead; see if apiRequestBody passes it through
    // or rewrites it. "toolCall" is the engine's alias.
    { role: "assistant", content: [
      { type: "thinking", thinking: "Second pass thinking", thinkingSignature: "sig_pi_shape_xyz" },
      { type: "toolCall", id: "toolu_2", name: "echo", input: { t: "pi shape" } },
    ] },
    { role: "user", content: "done" },
  ],
};

try {
  await mod.openCompletion(anthropicBody, "", null);
} catch (e) {
  console.log("err:", String(e).slice(0, 200));
}

const b = seen.body;
const msgs = b?.messages || [];

function describe(block) {
  const d = { type: block?.type };
  if (block?.cache_control) d.cache = `${block.cache_control.type}/${block.cache_control.ttl || "5m"}`;
  if (block?.text !== undefined) d.textLen = String(block.text).length;
  if (block?.thinking !== undefined) d.thinkingLen = String(block.thinking).length;
  if (block?.signature) d.signature = String(block.signature).slice(0, 24) + "...";
  if (block?.thinkingSignature) d.thinkingSignature = String(block.thinkingSignature).slice(0, 24) + "...";
  if (block?.source?.media_type) d.imageMediaType = block.source.media_type;
  if (block?.name) d.name = block.name;
  if (block?.id) d.id = block.id;
  if (block?.tool_use_id) d.tool_use_id = block.tool_use_id;
  return d;
}

const toolsOut = Array.isArray(b?.tools) ? b.tools.map((t) => ({ name: t.name, cache: t.cache_control ? `${t.cache_control.type}/${t.cache_control.ttl || "5m"}` : null })) : null;
const systemOut = Array.isArray(b?.system) ? b.system.map((s) => ({ textLen: (s.text || "").length, cache: s.cache_control ? `${s.cache_control.type}/${s.cache_control.ttl || "5m"}` : null })) : null;
console.log(JSON.stringify({
  betaHeader: seen.headers?.["anthropic-beta"],
  tools: toolsOut,
  system: systemOut,
  messageCount: msgs.length,
  perMessage: msgs.map((m, i) => ({
    i, role: m.role,
    content: Array.isArray(m.content) ? m.content.map(describe) : m.content,
  })),
}, null, 2));
