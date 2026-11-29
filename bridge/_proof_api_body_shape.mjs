/**
 * Unit-test apiRequestBody: feed it the same body the live proof sends and
 * inspect the markers it adds. No API calls; isolates whether the four
 * cache_control breakpoints are actually being written into the body.
 */
import * as mod from "./claude-desktop.mjs";

// apiRequestBody is a module-local; mod.openCompletion -> openApiCompletion ->
// apiRequestBody. We cannot call apiRequestBody directly, so re-create the
// scenario and look for the markers in a stubbed fetch's recorded body.
const seen = { headers: null, body: null };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/v1/messages")) {
    seen.headers = init?.headers;
    seen.body = init?.body ? JSON.parse(init.body) : null;
    // Return a fake 200 so openApiCompletion doesn't throw.
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { id: "test", type: "message", role: "assistant", content: [], model: "test", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`));
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  return realFetch(url, init);
};

const BIG = "This is a cacheable context block for the Claude Code transport proof. ".repeat(220);

// Smallest exported surface that triggers openApiCompletion is a direct call.
// mod.openCompletion is exported; it calls openApiCompletion when no
// FLASH_CLAUDE_WEBSITE env.
const anthropicBody = {
  model: "claude-opus-4-7",
  max_tokens: 50,
  system: "You are Claude Code, Anthropic's official CLI for Claude.\n" + BIG,
  tools: [
    { name: "echo", description: "e", input_schema: { type: "object", properties: { t: { type: "string" } }, required: ["t"] } },
    { name: "shell", description: "s", input_schema: { type: "object", properties: { c: { type: "string" } }, required: ["c"] } },
  ],
  messages: [{ role: "user", content: "pong" }],
};

try {
  await mod.openCompletion(anthropicBody, "", null);
} catch (e) {
  console.log("openCompletion threw:", String(e).slice(0, 200));
}

function cacheMarkers(obj, path = "") {
  const hits = [];
  if (!obj) return hits;
  if (Array.isArray(obj)) obj.forEach((v, i) => hits.push(...cacheMarkers(v, `${path}[${i}]`)));
  else if (typeof obj === "object") {
    if (obj.cache_control) hits.push({ path: path || "root", type: obj.cache_control?.type });
    for (const [k, v] of Object.entries(obj)) if (k !== "cache_control") hits.push(...cacheMarkers(v, path ? `${path}.${k}` : k));
  }
  return hits;
}

const outBody = seen.body;
const summary = {
  betaHeader: seen.headers?.["anthropic-beta"] || null,
  maxTokens: outBody?.max_tokens,
  stream: outBody?.stream,
  systemBlockCount: Array.isArray(outBody?.system) ? outBody.system.length : null,
  toolCount: Array.isArray(outBody?.tools) ? outBody.tools.length : null,
  cacheMarkers: cacheMarkers(outBody),
};
console.log(JSON.stringify(summary, null, 2));
process.exit(0);
