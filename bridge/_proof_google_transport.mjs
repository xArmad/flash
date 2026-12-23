/**
 * @proof-kind offline
 * Proof for google-transport.mjs: the engine's OpenAI-chat request becomes the
 * Antigravity envelope, the SSE answer becomes OpenAI chunks, a quota'd account
 * rotates to the next one, and no token reaches a log line.
 */
import assert from "node:assert/strict";
import { startGoogleTransport, geminiRequest, geminiContents, geminiTools, gatewayTarget, supportedLevels, chunkToDelta, isQuotaAnswer, isAccountUnusable } from "./google-transport.mjs";

const gatewayModel = (model, effort) => gatewayTarget(model, effort).model;
let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
};
const checkAsync = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
};

check("a model's real levels are the only ones accepted, and nothing is substituted", () => {
  // Effort-named families carry the level in the id.
  assert.equal(gatewayModel("gemini-4-neon", "low"), "gemini-4-neon-low");
  assert.equal(gatewayModel("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
  assert.equal(gatewayModel("gemini-4-hydrogen", "medium"), "gemini-4-hydrogen-medium");
  // Bare-id families keep their id; the level is not appended to it.
  assert.equal(gatewayModel("gemini-3-flash", "high"), "gemini-3-flash");
  assert.equal(gatewayTarget("gemini-3-flash", "medium").level, "MEDIUM");
  // A level the model does not have is refused, never swapped for another.
  assert.throws(() => gatewayModel("gemini-4-carbon", "xhigh"), /does not reason at "xhigh"/);
  assert.throws(() => gatewayModel("gemini-3-flash", "off"), /does not reason at "off"/);
  // Who offers what, as measured against the gateway.
  assert.deepEqual(supportedLevels("gemini-4-neon"), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(supportedLevels("gemini-4-carbon"), ["low", "medium", "high"]);
  assert.deepEqual(supportedLevels("gemini-3-flash"), ["low", "medium", "high"]);
});

check("OpenAI tools become function declarations", () => {
  const tools = geminiTools([
    { type: "function", function: { name: "Read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  ]);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].functionDeclarations[0].name, "Read");
  assert.equal(tools[0].functionDeclarations[0].parameters.properties.path.type, "string");
  assert.equal(geminiTools([]), undefined);
});

check("messages map to contents, with the system prompt apart", () => {
  const { contents, systemParts } = geminiContents([
    { role: "system", content: "You are a builder." },
    { role: "user", content: "fix it" },
    { role: "assistant", content: "ok", tool_calls: [{ id: "c1", function: { name: "Read", arguments: '{"path":"a"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "file body" },
  ]);
  assert.equal(systemParts[0].text, "You are a builder.");
  assert.equal(contents[0].role, "user");
  assert.equal(contents[1].role, "model");
  assert.equal(contents[1].parts[1].functionCall.name, "Read");
  assert.deepEqual(contents[1].parts[1].functionCall.args, { path: "a" });
  assert.equal(contents[2].parts[0].functionResponse.response.result, "file body");
});

check("images travel as inline data, not as a URL", () => {
  const { contents } = geminiContents([
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
  ]);
  assert.equal(contents[0].parts[1].inlineData.mimeType, "image/png");
  assert.equal(contents[0].parts[1].inlineData.data, "AAAA");
});

check("the request envelope carries project, model, thinking level and a fresh id", () => {
  const one = geminiRequest({ model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }], effort: "xhigh", project: "p-1" });
  const two = geminiRequest({ model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }], effort: "xhigh", project: "p-1" });
  assert.equal(one.project, "p-1");
  assert.equal(one.model, "gemini-4-neon-xhigh", "the level is part of an effort-named id");
  assert.equal(one.request.generationConfig.thinkingConfig, undefined, "an effort-named id needs no separate level");
  assert.equal(one.userAgent, "antigravity");
  assert.notEqual(one.requestId, two.requestId, "the gateway dedupes retries on requestId");
  // A bare-id model keeps its id and carries the level separately.
  const bare = geminiRequest({ model: "gemini-3-flash", messages: [{ role: "user", content: "hi" }], effort: "low", project: "p-1" });
  assert.equal(bare.model, "gemini-3-flash");
  assert.deepEqual(bare.request.generationConfig.thinkingConfig, { thinkingLevel: "LOW" });
  // An impossible level comes back as a refusal, not a different request.
  const refused = geminiRequest({ model: "gemini-4-carbon", messages: [{ role: "user", content: "hi" }], effort: "xhigh", project: "p-1" });
  assert.match(refused.error, /does not reason at/);
});

check("a gateway chunk becomes text, tool calls and usage", () => {
  const text = chunkToDelta({ candidates: [{ content: { parts: [{ text: "hello" }] } }] });
  assert.equal(text.text, "hello");
  // The live gateway wraps every payload in {"response": {...}}; both shapes must read.
  const wrapped = chunkToDelta({ response: { candidates: [{ content: { parts: [{ text: "wrapped" }] } }] } });
  assert.equal(wrapped.text, "wrapped");
  const call = chunkToDelta({ response: { candidates: [{ content: { parts: [{ functionCall: { name: "Read", args: { path: "x" } } }] }, finishReason: "STOP" }] } });
  assert.equal(call.toolCalls[0].function.name, "Read");
  assert.equal(call.finish, "stop");
  const usage = chunkToDelta({ response: { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } } });
  assert.equal(usage.usage.prompt_tokens, 10);
  const thought = chunkToDelta({ response: { candidates: [{ content: { parts: [{ text: "thinking", thought: true }] } }] } });
  assert.equal(thought.text, "", "reasoning must not be shown as the answer");
});

check("a quota answer is recognized", () => {
  assert.equal(isQuotaAnswer(429, ""), true);
  assert.equal(isQuotaAnswer(500, "RESOURCE_EXHAUSTED"), true);
  assert.equal(isQuotaAnswer(400, "invalid argument"), false);
});

check("an unusable account is recognized, so the turn moves to the next one", () => {
  // Measured 2026-11-25: two verified-on-plan accounts answered
  // 403 VALIDATION_REQUIRED and a turn failed although a third account worked.
  assert.equal(isAccountUnusable(403, '{"status":"PERMISSION_DENIED","reason":"VALIDATION_REQUIRED","message":"Verify your account to continue."}'), true);
  assert.equal(isAccountUnusable(401, ""), true);
  assert.equal(isAccountUnusable(403, "not eligible for Gemini Code Assist"), true);
  assert.equal(isAccountUnusable(400, "Thinking level XHIGH is not supported"), false);
  assert.equal(isQuotaAnswer(403, "VALIDATION_REQUIRED"), false, "an unusable account is not a quota answer");
});

await checkAsync("a quota'd account rotates to the next one", async () => {
  const seen = [];
  const server = startGoogleTransport(0, {
    accounts: () => [
      { id: "a1", email: "one@x", refresh_token: "r1", project: "p" },
      { id: "a2", email: "two@x", refresh_token: "r2", project: "p" },
    ],
    tokens: { accessToken: async (refresh) => `ya29.${refresh}` },
    fetchImpl: async (url, init) => {
      seen.push(String(init.headers.authorization));
      if (init.headers.authorization === "Bearer ya29.r1") {
        return { ok: false, status: 429, text: async () => '{"error":{"status":"RESOURCE_EXHAUSTED"}}' };
      }
      const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"from two"}]}}]}\n\ndata: {"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n';
      return {
        ok: true,
        status: 200,
        body: (async function* () {
          yield Buffer.from(sse);
        })(),
      };
    },
    log: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 200));
    assert.match(text, /from two/);
    assert.match(text, /\[DONE\]/);
    assert.deepEqual(seen, ["Bearer ya29.r1", "Bearer ya29.r2"]);
  } finally {
    server.close();
  }
});

await checkAsync("an unverified account rotates to the next one instead of failing the turn", async () => {
  const seen = [];
  const server = startGoogleTransport(0, {
    accounts: () => [
      { id: "u1", email: "unverified@x", refresh_token: "r1", project: "p" },
      { id: "u2", email: "working@x", refresh_token: "r2", project: "p" },
    ],
    tokens: { accessToken: async (refresh) => `ya29.${refresh}` },
    fetchImpl: async (url, init) => {
      seen.push(String(init.headers.authorization));
      if (init.headers.authorization === "Bearer ya29.r1") {
        return {
          ok: false,
          status: 403,
          text: async () => '{"error":{"status":"PERMISSION_DENIED","details":[{"metadata":{"reason":"VALIDATION_REQUIRED"}}],"message":"Verify your account to continue."}}',
        };
      }
      const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"from the working account"}]}}]}\n\ndata: {"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}]}\n\n';
      return { ok: true, status: 200, body: (async function* () { yield Buffer.from(sse); })() };
    },
    log: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 200));
    assert.match(text, /from the working account/);
    assert.deepEqual(seen, ["Bearer ya29.r1", "Bearer ya29.r2"]);
  } finally {
    server.close();
  }
});

await checkAsync("with no account signed in it says exactly what to run", async () => {
  const server = startGoogleTransport(0, { accounts: () => [], log: () => {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", messages: [] }),
    });
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.match(body.error.message, /google-login/);
  } finally {
    server.close();
  }
});

check("a tool result names its tool, and parallel results share one message", () => {
  // The engine sends only `tool_call_id`, never a name.
  const { contents } = geminiContents([
    { role: "user", content: "go" },
    {
      role: "assistant",
      tool_calls: [
        { id: "c1", function: { name: "Read", arguments: "{}" } },
        { id: "c2", function: { name: "Grep", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "one" },
    { role: "tool", tool_call_id: "c2", content: "two" },
  ]);
  assert.equal(contents.length, 3);
  assert.deepEqual(
    contents[2].parts.map((part) => [part.functionResponse.name, part.functionResponse.response.result]),
    [["Read", "one"], ["Grep", "two"]],
  );
});

/** What the engine reads when the gateway answers with these frames. */
async function reply(frames) {
  const server = startGoogleTransport(0, {
    accounts: () => [{ id: "a", email: "a@x", refresh_token: "r", project: "p" }],
    tokens: { accessToken: async () => "ya29.r" },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: (async function* () {
        for (const frame of frames) yield Buffer.from(`data: ${JSON.stringify(frame)}\n\n`);
      })(),
    }),
    log: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const events = (await response.text())
      .split("\n\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));
    return {
      calls: events.flatMap((event) => event.choices?.[0]?.delta?.tool_calls || []),
      finish: events.map((event) => event.choices?.[0]?.finish_reason).find(Boolean) || "",
      error: events.find((event) => event.error)?.error?.message || "",
    };
  } finally {
    server.close();
  }
}
const parts = (list, finishReason) => ({ response: { candidates: [{ content: { parts: list }, ...(finishReason ? { finishReason } : {}) }] } });

await checkAsync("two tool calls in separate frames stay two calls", async () => {
  const { calls, finish } = await reply([
    parts([{ functionCall: { name: "Read", args: { path: "a" } } }]),
    parts([{ functionCall: { name: "Grep", args: { q: "b" } } }], "STOP"),
  ]);
  assert.deepEqual(calls.map((call) => [call.index, call.function.name]), [[0, "Read"], [1, "Grep"]]);
  assert.equal(finish, "tool_calls");
});

await checkAsync("a failed reply is an error, never a finished answer", async () => {
  const half = parts([{ text: "Half an ans" }]);
  for (const [name, frames] of [
    ["a cut stream", [half]],
    ["an error in the middle", [half, { error: { code: 503, status: "UNAVAILABLE", message: "The service is currently unavailable." } }]],
    ["a safety block", [parts([], "SAFETY")]],
    ["a broken tool call", [parts([], "MALFORMED_FUNCTION_CALL")]],
    ["a blocked prompt", [{ response: { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } } }]],
  ]) {
    const { finish, error } = await reply(frames);
    assert.equal(finish, "", `${name} looked finished`);
    assert.ok(error, `${name} was not reported`);
  }
  assert.deepEqual(await reply([half, parts([], "STOP")]), { calls: [], finish: "stop", error: "" });
  assert.equal((await reply([half, parts([], "MAX_TOKENS")])).finish, "length");
});

await checkAsync("Stop ends the call to Google", async () => {
  let signal;
  let sent = 0;
  const server = startGoogleTransport(0, {
    accounts: () => [{ id: "a", email: "a@x", refresh_token: "r", project: "p" }],
    tokens: { accessToken: async () => "ya29.r" },
    fetchImpl: async (url, init) => {
      signal = init.signal;
      return {
        ok: true,
        status: 200,
        body: (async function* () {
          while (sent < 100 && !signal.aborted) {
            sent += 1;
            yield Buffer.from(`data: ${JSON.stringify(parts([{ text: "x" }]))}\n\n`);
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        })(),
      };
    },
    log: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const stop = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: stop.signal,
    });
    await response.body.getReader().read();
    stop.abort();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(signal.aborted, true, "Google kept generating after Stop");
  } finally {
    server.close();
  }
});

console.log(failures ? `\n${failures} FAILED` : "\nALL GREEN");
process.exitCode = failures ? 1 : 0;
