/**
 * §78 2026-11-08 — fake model providers for the offline lifecycle matrix.
 *
 * Two local HTTP servers, one per route the slot serves:
 *   - startFakeOpenAI():    OpenCode Go / DeepSeek shape (POST /v1/chat/completions, SSE `data:` chunks)
 *   - startFakeAnthropic(): Messages API shape (POST /v1/messages, SSE `event:`/`data:`), the upstream
 *                           of claude-desktop.mjs when FLASH_ANTHROPIC_BASE points here.
 *
 * Every request is recorded ({ n, at, headers, body }). What a request gets back
 * is the next item of `plan` (a queue the proof fills), or a plain text answer
 * `answer-N` when the queue is empty. Plan items, both servers unless noted:
 *   { kind: "text", text?, inputTokens? }     one text block, clean finish (inputTokens: the usage the
 *                                             provider reports, to push the engine into compaction)
 *   { kind: "tool", path }                    one tool call `read` {file_path} (the the engine tool name)
 *   { kind: "hold" }                          park until release(); then a text answer (mid-stream restarts)
 *   { kind: "slow" }                          200 + a whitespace text delta every 1.5 s until release(); then the
 *                                             answer (a long reply that keeps the turn alive and busy)
 *   { kind: "status", status, message? }      an HTTP error answer (429, 529, 500...), JSON body
 *   { kind: "stream-error", type? }           200 + message_start, then an SSE `error` event (Anthropic only:
 *                                             the live overloaded_error row of 2026-11-08 08:19Z)
 *   { kind: "empty" }                         200 with no content block at all (the API classifier shape
 *                                             of §76: inputTokens 4, no content, end_turn)
 *   { kind: "idle" }                          200 headers, then only keepalive comments/pings forever
 *   { kind: "cut" }                           200 + the start of an answer, then the socket is destroyed
 *
 * Nothing here is clever: the point is that the WHOLE slot (the old slot (removed), a real
 * the engine worker, the real extension, the real claude-desktop transport) runs against
 * these in a temp folder, so a lifecycle event is a plan item plus a process
 * action, not something that has to happen to the owner first.
 */
import http from "node:http";

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw || "{}"); } catch { body = { _raw: raw }; }
      resolve(body);
    });
  });
}

function makeState() {
  const state = {
    requests: [],
    plan: [],
    port: 0,
    server: null,
    idleTimers: new Set(),
    waiters: [],
    release() {
      const list = state.waiters.splice(0);
      for (const r of list) r();
    },
    /** resolves when the n-th request (1-based, cumulative) has been received */
    async seen(n, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (state.requests.length >= n) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    },
    async close() {
      for (const t of state.idleTimers) clearInterval(t);
      state.idleTimers.clear();
      state.release();
      // an idle stream a dead worker left half-open would keep close() waiting
      try { state.server.closeAllConnections(); } catch { /* older Node */ }
      await Promise.race([new Promise((r) => state.server.close(() => r())), new Promise((r) => setTimeout(r, 5_000))]);
    },
  };
  return state;
}

function nextPlan(state) {
  return state.plan.length ? state.plan.shift() : { kind: "text" };
}

async function listen(state, server) {
  state.server = server;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  state.port = server.address().port;
  return state;
}

// ---------------------------------------------------------------- OpenAI shape

export async function startFakeOpenAI() {
  const state = makeState();
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const n = state.requests.push({ n: state.requests.length + 1, at: Date.now(), headers: req.headers, body, url: req.url });
    let item = nextPlan(state);
    if (item.kind === "hold") {
      await new Promise((r) => state.waiters.push(r));
      item = { kind: "text", text: item.text };
    }
    if (item.kind === "status") {
      res.writeHead(item.status, { "content-type": "application/json", ...(item.headers || {}) });
      res.end(JSON.stringify({ error: { message: item.message || `fake ${item.status}`, type: item.status === 429 ? "rate_limit_error" : "server_error", code: String(item.status) } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const chunk = (delta, finish = null, usage) => {
      const payload = { id: `r${n}`, object: "chat.completion.chunk", created: 0, model: body.model || "deepseek-v4.1-flash", choices: [{ index: 0, delta, finish_reason: finish }] };
      if (usage) payload.usage = usage;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const promptTokens = Number(item.inputTokens) || 100;
    const usage = { prompt_tokens: promptTokens, completion_tokens: 2, total_tokens: promptTokens + 2 };
    if (item.kind === "idle") {
      const t = setInterval(() => { try { res.write(": keepalive\n\n"); } catch { clearInterval(t); } }, 1000);
      state.idleTimers.add(t);
      res.on("close", () => { clearInterval(t); state.idleTimers.delete(t); });
      return;
    }
    if (item.kind === "cut") {
      chunk({ role: "assistant", content: "answer-" });
      setTimeout(() => res.destroy(), 50);
      return;
    }
    if (item.kind === "slow") {
      chunk({ role: "assistant", content: " " });
      const t = setInterval(() => { try { chunk({ content: " " }); } catch { clearInterval(t); } }, 1500);
      state.idleTimers.add(t);
      await new Promise((r) => state.waiters.push(r));
      clearInterval(t);
      state.idleTimers.delete(t);
      chunk({ content: item.text || `answer-${n}` });
      chunk({}, "stop", usage);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (item.kind === "empty") {
      chunk({ role: "assistant", content: "" });
      chunk({}, "stop", usage);
      res.end("data: [DONE]\n\n");
      return;
    }
    if (item.kind === "tool") {
      const args = JSON.stringify({ file_path: item.path || "C:\\Users\\armad\\Documents\\reversecursor-playground\\matrix.txt" });
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: "read", arguments: "" } }] });
      chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] });
      chunk({}, "tool_calls", usage);
      res.end("data: [DONE]\n\n");
      return;
    }
    chunk({ role: "assistant", content: item.text || `answer-${n}` });
    chunk({}, "stop", usage);
    res.end("data: [DONE]\n\n");
  });
  return listen(state, server);
}

// ------------------------------------------------------------- Anthropic shape

export async function startFakeAnthropic() {
  const state = makeState();
  const server = http.createServer(async (req, res) => {
    if (!String(req.url || "").startsWith("/v1/messages")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "fake: not found" } }));
      return;
    }
    const body = await readBody(req);
    const n = state.requests.push({ n: state.requests.length + 1, at: Date.now(), headers: req.headers, body, url: req.url });
    let item = nextPlan(state);
    if (item.kind === "hold") {
      await new Promise((r) => state.waiters.push(r));
      item = { kind: "text", text: item.text };
    }
    if (item.kind === "status") {
      const type = item.status === 429 ? "rate_limit_error" : item.status === 529 ? "overloaded_error" : "api_error";
      res.writeHead(item.status, { "content-type": "application/json", "request-id": `req_fake_${n}`, ...(item.headers || {}) });
      res.end(JSON.stringify({ type: "error", error: { type, message: item.message || (item.status === 529 ? "Overloaded" : `fake ${item.status}`) }, request_id: `req_fake_${n}` }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": `req_fake_${n}` });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const model = String(body.model || "claude-sonnet-5-5");
    const start = (inputTokens = 100) => ev("message_start", { message: { id: `msg_fake_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } });
    const finish = (stopReason, outputTokens = 2) => {
      ev("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens } });
      ev("message_stop", {});
      res.end();
    };
    if (item.kind === "idle") {
      start();
      const t = setInterval(() => { try { ev("ping", {}); } catch { clearInterval(t); } }, 1000);
      state.idleTimers.add(t);
      res.on("close", () => { clearInterval(t); state.idleTimers.delete(t); });
      return;
    }
    if (item.kind === "stream-error") {
      start();
      ev("error", { error: { details: null, type: item.type || "overloaded_error", message: item.message || "Overloaded" }, request_id: `req_fake_${n}` });
      res.end();
      return;
    }
    if (item.kind === "empty") {
      start(4);
      finish("end_turn", 0);
      return;
    }
    if (item.kind === "cut") {
      start();
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "answer-" } });
      setTimeout(() => res.destroy(), 50);
      return;
    }
    if (item.kind === "slow") {
      start();
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      const tick = () => ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: " " } });
      tick();
      const t = setInterval(() => { try { tick(); } catch { clearInterval(t); } }, 1500);
      state.idleTimers.add(t);
      await new Promise((r) => state.waiters.push(r));
      clearInterval(t);
      state.idleTimers.delete(t);
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: item.text || `answer-${n}` } });
      ev("content_block_stop", { index: 0 });
      finish("end_turn");
      return;
    }
    start(Number(item.inputTokens) || 100);
    if (item.kind === "tool") {
      const input = { file_path: item.path || "C:\\Users\\armad\\Documents\\reversecursor-playground\\matrix.txt" };
      ev("content_block_start", { index: 0, content_block: { type: "tool_use", id: `toolu_fake_${n}`, name: "read", input: {} } });
      ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
      ev("content_block_stop", { index: 0 });
      finish("tool_use", 20);
      return;
    }
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: item.text || `answer-${n}` } });
    ev("content_block_stop", { index: 0 });
    finish("end_turn");
  });
  return listen(state, server);
}
