/**
 * @proof-kind offline
 * Freebuff Desktop transport: the engine-facing OpenAI endpoint on 127.0.0.1:8773
 * translated to Freebuff's own Chat Completions wire, driven end to end against
 * a fake upstream (no network, no vault, no Bun).
 *
 * Covers: the client-gate body the transport builds from Cursor's real tool
 * list (no foreign tool name, no foreign system marker, official signature
 * tools, official system opening, no sampling params), Cursor <-> Freebuff
 * tool name and argument translation both ways, history replay, real usage
 * forwarding, session admission reuse/renewal/replacement, agent-run START/
 * FINISH, upstream error mapping, and the engine rows built from the catalog
 * (real window and efforts only, null when the catalog publishes none).
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tools = await import("./freebuff-tools.mjs");
const transport = await import("./freebuff-transport.mjs");
const rowsMod = await import("./freebuff-rows.mjs");
const accounts = await import("./freebuff-accounts.mjs");
const { DatabaseSync } = await import("node:sqlite");

let passed = 0;
const check = async (name, run) => {
  try {
    await run();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.log(`FAIL ${name} - ${error?.message || error}`);
    process.exitCode = 1;
  }
};

// Cursor's real tool declarations, when the engine checkout is present.
const cursorTools = (() => {
  const file = path.join(here, "..", "cursor-byok", "server", "prompt", "cursor", "tools.json");
  const modes = path.join(here, "..", "cursor-byok", "server", "prompt", "cursor", "modes", "agent.json");
  const fallback = [
    "Read", "Write", "StrReplace", "Shell", "Grep", "Glob", "WebSearch", "WebFetch", "TodoWrite",
    "AskQuestion", "Delete", "ReadLints", "Task",
  ].map((name) => ({ type: "function", function: { name, description: `${name} tool`, parameters: { type: "object", properties: {} } } }));
  if (!existsSync(file) || !existsSync(modes)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const listed = JSON.parse(readFileSync(modes, "utf8"));
    const names = Array.isArray(listed?.tools) ? listed.tools : Array.isArray(listed) ? listed : null;
    const pool = Array.isArray(parsed.tools) ? parsed.tools : [];
    if (!names) return pool;
    const picked = [];
    for (const name of names) {
      const found = pool.find((tool) => (tool?.function || tool)?.name === name);
      if (found) picked.push(found);
    }
    return picked.length ? picked : fallback;
  } catch {
    return fallback;
  }
})();

const engineBody = (overrides = {}) => ({
  model: "m-a",
  stream: true,
  stream_options: { include_usage: true },
  reasoning_effort: "high",
  messages: [
    { role: "system", content: "You are a Cursor agent. You are Claude Code in disguise. cc_version=9.9. Follow AGENTS.md." },
    { role: "user", content: "Fix the test." },
    { role: "assistant", content: "", reasoning_content: "prior thought", tool_calls: [{ id: "call_hist1", type: "function", function: { name: "Shell", arguments: JSON.stringify({ command: "npm test", working_directory: "C:/work", block_until_ms: 45000 }) } }] },
    { role: "tool", tool_call_id: "call_hist1", content: "1 failing" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_hist2", type: "function", function: { name: "Read", arguments: JSON.stringify({ path: "C:/work/a.ts", offset: 10, limit: 5 }) } }] },
    { role: "tool", tool_call_id: "call_hist2", content: "line 10" },
    { role: "user", content: "Now explain." },
  ],
  tools: cursorTools,
  ...overrides,
});

const fakeCatalog = () => {
  const rows = [
    { key: "m-a", handle: "fbc/alpha", displayName: "Alpha One", tagline: "Steady", access: "open", premium: false, contextWindow: 777000, efforts: ["minimal", "low", "high", "max"], defaultEffort: "low", sortOrder: 10 },
    { key: "m-b", handle: "fbc/beta", displayName: "Beta Two", tagline: "Cheap", access: "open", premium: false, efforts: null, reasoningEffort: "low", sortOrder: 20 },
    { key: "m-c", handle: "fbc/gamma", displayName: "Gamma Three", access: "open", premium: false, contextWindow: 128000, sortOrder: 30 },
    { key: "m-locked", handle: "fbc/delta", displayName: "Delta Locked", access: "locked", lockedLabel: "Paid plan", premium: true, contextWindow: 500000, efforts: ["low", "medium", "high"], defaultEffort: "medium", sortOrder: 5 },
    { key: "m-paid", handle: "fbc/paid", displayName: "Epsilon Paid", access: "open", premium: true, contextWindow: 900000, efforts: ["high"], defaultEffort: "high", sortOrder: 15 },
  ];
  const byKey = new Map(rows.map((row) => [row.key, row]));
  return { fetchId: "fetch-proof-1", rows, byKey, fetchedAt: 0, version: "proof", refreshAt: 0 };
};

await check("F0 device signature is the six-line Ed25519 payload Freebuff checks", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const account = { keyId: "key-proof", privateKey, token: "tok-secret", userId: "u1" };
  const body = JSON.stringify({ model: "x" });
  const headers = accounts.deviceHeaders(account, "post", "/api/v1/chat/completions", body, "fetch-1");
  const ts = headers["x-freebuff-device-ts"];
  const bodyHash = crypto.createHash("sha256").update(body, "utf8").digest("hex");
  const payload = ["freebuff-device-v1", "POST", "/api/v1/chat/completions", ts, bodyHash, "fetch-1"].join("\n");
  assert.equal(payload.split("\n").length, 6);
  assert.equal(headers["x-freebuff-device-key"], "key-proof");
  assert.equal(crypto.verify(null, Buffer.from(payload, "utf8"), publicKey, Buffer.from(headers["x-freebuff-device-sig"], "base64url")), true);
  const redacted = accounts.redactFreebuff(`Bearer ${account.token} failed for ${account.keyId}`, account);
  assert.ok(!redacted.includes("tok-secret"));
  assert.ok(!redacted.includes("key-proof"));
});

await check("F1 the upstream body built from Cursor's agent tools passes the client gate mirror", () => {
  const plan = tools.buildToolPlan(cursorTools);
  assert.ok(plan.upstream.length >= 13, `expected Cursor's agent tools, got ${plan.upstream.length}`);
  for (const tool of plan.upstream) {
    const name = tool.function.name;
    assert.ok(!tools.FOREIGN_TOOL_NAMES.has(name), `${name} is a foreign tool name`);
    assert.ok(!tools.FOREIGN_TOOL_NAMES.has(tool.function.name), `${name} collides`);
    if (name.startsWith("client_")) continue;
    const keys = tools.schemaPropertyKeys(tool.function.parameters);
    assert.ok(keys && keys.size > 0, `${name} has no parameters`);
    for (const key of keys) assert.ok(tools.OFFICIAL_TOOL_KEYS[name].includes(key), `${name}.${key} is not an official parameter`);
  }
  const names = plan.upstream.map((tool) => tool.function.name);
  for (const want of ["read_files", "write_file", "str_replace", "run_terminal_command", "code_search", "glob", "read_url", "web_search", "write_todos", "ask_user", "client_Delete", "client_ReadLints", "client_Task"]) {
    assert.ok(names.includes(want), `missing upstream tool ${want}`);
  }
  const system = tools.buildUpstreamSystem(engineBody().messages, cursorTools.map((tool) => tool.function.name), { dateText: "December 27, 2026" });
  assert.ok(system.startsWith("You are a Cursor agent."), "engine system prompt comes first");
  assert.ok(!system.includes("You are Buffy"), "no Freebuff opening is added");
  assert.ok(!system.includes("Current date:"), "no Freebuff date line is added");
  assert.ok(!system.includes("Tool names:"), "no Freebuff tool note is added");
  assert.ok(system.includes("Follow AGENTS.md."));
  const body = { model: "fbc/alpha", messages: tools.buildUpstreamMessages(engineBody().messages, system), tools: plan.upstream, tool_choice: "auto", stream: true };
  const verdict = tools.detectForeignClient(body);
  assert.equal(verdict.signal, null, `gate mirror flagged ${verdict.signal} ${JSON.stringify(verdict)}`);
  assert.ok(!JSON.stringify(body.messages).includes("cc_version="));
  assert.ok(!JSON.stringify(body.messages).includes("You are Claude Code"));
});

await check("F2 history replays the way Freebuff Desktop sends it (names, args, tool messages, reasoning)", () => {
  const system = tools.buildUpstreamSystem(engineBody().messages, ["Read", "Shell", "Write"], { dateText: "December 27, 2026" });
  const messages = tools.buildUpstreamMessages(engineBody().messages, system);
  assert.equal(messages[0].role, "system");
  assert.ok(messages[0].content.startsWith("You are a Cursor agent."));
  assert.ok(!messages[0].content.includes("You are Buffy"));
  assert.ok(!messages[0].content.includes("Current date:"));
  assert.ok(messages[0].content.includes("Follow AGENTS.md."));
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  const user = messages.find((m) => m.role === "user");
  assert.deepEqual(user.content, [{ type: "text", text: "Fix the test." }]);
  const assistants = messages.filter((m) => m.role === "assistant");
  assert.equal(assistants[0].reasoning_content, "prior thought");
  assert.equal(assistants[0].tool_calls[0].id, "call_hist1");
  assert.equal(assistants[0].tool_calls[0].function.name, "run_terminal_command");
  assert.deepEqual(JSON.parse(assistants[0].tool_calls[0].function.arguments), { command: "npm test", cwd: "C:/work", timeout_seconds: 45 });
  assert.equal(assistants[1].tool_calls[0].function.name, "read_files");
  assert.deepEqual(JSON.parse(assistants[1].tool_calls[0].function.arguments), { paths: [{ path: "C:/work/a.ts", offset: 10, limit: 5 }] });
  const toolMsgs = messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => [m.tool_call_id, m.content]), [["call_hist1", "1 failing"], ["call_hist2", "line 10"]]);
});

await check("F3 upstream calls translate back to the exact Cursor tool and arguments", () => {
  const plan = tools.buildToolPlan(cursorTools);
  const one = (name, args) => tools.translateToolCall(name, JSON.stringify(args), plan);
  assert.deepEqual(one("read_files", { paths: ["C:/x.ts", { path: "C:/y.ts", offset: 3, limit: 9 }] }), [
    { name: "Read", arguments: JSON.stringify({ path: "C:/x.ts" }) },
    { name: "Read", arguments: JSON.stringify({ path: "C:/y.ts", offset: 3, limit: 9 }) },
  ]);
  assert.deepEqual(one("write_file", { path: "C:/a.ts", content: "hi", instructions: "write" }), [{ name: "Write", arguments: JSON.stringify({ path: "C:/a.ts", contents: "hi" }) }]);
  const replaced = one("str_replace", { path: "C:/a.ts", replacements: [{ oldString: "a", newString: "b" }, { oldString: "c", newString: "d", allowMultiple: true }] });
  assert.deepEqual(replaced, [
    { name: "StrReplace", arguments: JSON.stringify({ path: "C:/a.ts", old_string: "a", new_string: "b" }) },
    { name: "StrReplace", arguments: JSON.stringify({ path: "C:/a.ts", old_string: "c", new_string: "d", replace_all: true }) },
  ]);
  assert.deepEqual(one("run_terminal_command", { command: "npm run dev", cwd: "C:/w", process_type: "BACKGROUND" }), [
    { name: "Shell", arguments: JSON.stringify({ command: "npm run dev", working_directory: "C:/w", block_until_ms: 0 }) },
  ]);
  assert.deepEqual(one("run_terminal_command", { command: "ls", timeout_seconds: 12 }), [{ name: "Shell", arguments: JSON.stringify({ command: "ls", block_until_ms: 12000 }) }]);
  assert.deepEqual(one("code_search", { pattern: "handleAuth", flags: "-i -C 2 -g '*.ts' --type py -l", cwd: "C:/w" }), [
    { name: "Grep", arguments: JSON.stringify({ pattern: "handleAuth", path: "C:/w", output_mode: "files_with_matches", i: true, C: 2, glob: "*.ts", type: "py" }) },
  ]);
  assert.deepEqual(one("code_search", { pattern: "a.b(c)", flags: "-F" }), [
    { name: "Grep", arguments: JSON.stringify({ pattern: "a\\.b\\(c\\)", output_mode: "content" }) },
  ]);
  assert.deepEqual(one("glob", { pattern: "src/**/*.ts", cwd: "C:/w" }), [{ name: "Glob", arguments: JSON.stringify({ glob_pattern: "src/**/*.ts", target_directory: "C:/w" }) }]);
  assert.deepEqual(one("read_url", { url: "https://example.com", max_chars: 4000 }), [{ name: "WebFetch", arguments: JSON.stringify({ url: "https://example.com" }) }]);
  assert.deepEqual(one("web_search", { query: "freebuff" }), [{ name: "WebSearch", arguments: JSON.stringify({ search_term: "freebuff" }) }]);
  assert.deepEqual(one("write_todos", { todos: [{ id: "1", content: "do", status: "in_progress" }] }), [
    { name: "TodoWrite", arguments: JSON.stringify({ todos: [{ id: "1", content: "do", status: "in_progress" }], merge: false }) },
  ]);
  assert.deepEqual(one("ask_user", { questions: [{ id: "q", prompt: "Pick", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], allow_multiple: true }] }), [
    { name: "AskQuestion", arguments: JSON.stringify({ questions: [{ id: "q", prompt: "Pick", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], allow_multiple: true }] }) },
  ]);
  assert.deepEqual(one("client_Delete", { path: "C:/gone.ts" }), [{ name: "Delete", arguments: JSON.stringify({ path: "C:/gone.ts" }) }]);
  assert.deepEqual(one("client_Task", { description: "d", prompt: "p" }), [{ name: "Task", arguments: JSON.stringify({ description: "d", prompt: "p" }) }]);
  assert.equal(tools.upstreamToolName("Delete"), "client_Delete");
  assert.equal(tools.cursorArgsToUpstream("Write", { path: "C:/a", contents: "x" }).content, "x");
  const grepBack = tools.cursorArgsToUpstream("Grep", { pattern: "x", path: "C:/w", i: true, output_mode: "count", head_limit: 7 });
  assert.equal(grepBack.flags, "-i -c");
  assert.equal(grepBack.maxResults, 7);
});

await check("F4 telemetry keeps only real published account numbers", () => {
  const session = accounts.summarizeSession({
    status: "active",
    accessTier: "full",
    freebucks: { balance: 150, daily: { limit: 150, spent: 3, remaining: 147, resetAt: "2026-12-27T06:00:00.000Z" }, wallet: { balance: 0 }, prices: { "m-a": 10, bad: "x" } },
    freeWindows: { dayUsed: 1, dayLimit: 5, weekUsed: 2, weekLimit: 14, monthUsed: 4, monthLimit: 40 },
  });
  assert.equal(session.balance, 150);
  assert.equal(session.dailySpent, 3);
  assert.deepEqual(session.windows, { dayUsed: 1, dayLimit: 5, weekUsed: 2, weekLimit: 14, monthUsed: 4, monthLimit: 40 });
  assert.deepEqual(session.prices, { "m-a": 10 });
  const usage = accounts.summarizeUsage({ recent: { days: 7, messages: 12, inputTokens: 100, cacheReadTokens: 60, outputTokens: 20, totalTokens: 120 }, sessionsByModel: [{ model: "fbc/alpha", sessions: 2, units: 1.5 }], lifetime: { totalTokens: 999 } });
  assert.equal(usage.recent.totalTokens, 120);
  assert.equal(usage.sessionsByModel[0].model, "fbc/alpha");
  assert.equal(usage.lifetimeTokens, 999);
});

// ---- the HTTP transport against a fake Freebuff upstream ----------------------

function sseText(frames) {
  return frames.map((frame) => (frame.startsWith(":") ? `${frame}\n` : `data: ${frame}\n\n`)).join("");
}

const fakeUpstream = (status, text) => {
  const buf = Buffer.from(text, "utf8");
  const cut = Math.max(1, Math.floor(buf.length / 3));
  return {
    status,
    headers: {},
    async* bodyStream() {
      yield buf.subarray(0, cut);
      yield buf.subarray(cut, cut * 2);
      yield buf.subarray(cut * 2);
    },
    readAll: async () => buf,
    abort() {},
  };
};

const TOOL_SSE = sseText([
  ": connected 2026-12-27T03:00:00.000Z",
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "think " }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_up_1", type: "function", function: { name: "read_files", arguments: "{\"paths\":[\"C:/x" } }] }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ".ts\", {\"path\":\"C:/y.ts\",\"offset\":3,\"limit\":9}]}" } }] }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_up_2", type: "function", function: { name: "run_terminal_command", arguments: "{\"command\":\"ls\",\"cwd\":\"C:/w\"}" } }] }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "fbc/alpha", choices: [], usage: { prompt_tokens: 1200, completion_tokens: 34, total_tokens: 1234, prompt_tokens_details: { cached_tokens: 512, created_cache_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 7 }, cost: 0 } }),
  "[DONE]",
]);

const TEXT_SSE = (text) => sseText([
  ": connected 2026-12-27T03:00:00.000Z",
  JSON.stringify({ id: "chatcmpl-2", model: "fbc/beta", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
  JSON.stringify({ id: "chatcmpl-2", model: "fbc/beta", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } }),
  "[DONE]",
]);

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

await check("F5 the transport runs admission, agent runs, gate-clean chat and real usage end to end", async () => {
  let clock = Date.parse("2026-12-27T03:00:00.000Z");
  const now = () => clock;
  const catalog = fakeCatalog();
  const admitCalls = [];
  const endCalls = [];
  const runStarts = [];
  const runFinishes = [];
  const chatCalls = [];
  let telemetryRefreshes = 0;
  let chatImpl = null;
  const fb = {
    refreshTelemetry: async () => { telemetryRefreshes += 1; return null; },
    hasFreebuffVault: () => true,
    loadAccount: async () => ({ token: "tok-secret", userId: "user-1", email: "owner@example.com", installId: "inst-1", clientVersion: "9.9.9-proof" }),
    getCatalog: async () => catalog,
    catalogCached: () => catalog,
    admitSession: async (account, args) => {
      admitCalls.push(args);
      return { httpStatus: 200, json: { status: "active", instanceId: args.instanceId, model: args.handle, admittedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + 3_600_000).toISOString() }, text: "" };
    },
    endSession: async (account, instanceId) => { endCalls.push(instanceId); return { status: 200, text: "{}" }; },
    startAgentRun: async () => { const runId = `run-${runStarts.length + 1}`; runStarts.push(runId); return { httpStatus: 200, runId, text: "{}" }; },
    finishAgentRun: async (account, runId, opts) => { runFinishes.push({ runId, ...opts }); return { httpStatus: 200, text: "{}" }; },
    openChatStream: async (account, { body, catalog: cat }) => {
      chatCalls.push({ body: JSON.parse(body), catalog: cat });
      return chatImpl(JSON.parse(body));
    },
  };
  const finished = [];
  const log = (line) => finished.push(line);
  const server = transport.startFreebuffTransport(0, { fb, now, log: (line) => { if (process.env.FREEBUFF_PROOF_VERBOSE) log(line); } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body) => {
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text };
  };
  const parseChunks = (text) => text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).filter((p) => p !== "[DONE]").map((p) => JSON.parse(p));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  try {
    // 1. Tool-call stream on m-a at effort high.
    chatImpl = async () => fakeUpstream(200, TOOL_SSE);
    const first = await post(engineBody({ model: "m-a", reasoning_effort: "high" }));
    assert.equal(first.status, 200);
    const chunks = parseChunks(first.text);
    const content = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    const reasoning = chunks.map((c) => c.choices?.[0]?.delta?.reasoning_content || "").join("");
    assert.equal(content, "Hello");
    assert.equal(reasoning, "think ");
    assert.ok(chunks.every((c) => c.model === "m-a"), "chunks carry the engine model id");
    const toolDelta = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
    assert.equal(toolDelta.length, 3);
    assert.deepEqual(toolDelta.map((t) => t.function.name), ["Read", "Read", "Shell"]);
    assert.deepEqual(JSON.parse(toolDelta[0].function.arguments), { path: "C:/x.ts" });
    assert.deepEqual(JSON.parse(toolDelta[1].function.arguments), { path: "C:/y.ts", offset: 3, limit: 9 });
    assert.deepEqual(JSON.parse(toolDelta[2].function.arguments), { command: "ls", working_directory: "C:/w" });
    assert.equal(new Set(toolDelta.map((t) => t.id)).size, 3);
    const final = chunks[chunks.length - 1];
    assert.equal(final.choices[0].finish_reason, "tool_calls");
    assert.deepEqual(final.usage, { prompt_tokens: 1200, completion_tokens: 34, total_tokens: 1234, prompt_tokens_details: { cached_tokens: 512 }, completion_tokens_details: { reasoning_tokens: 7 } });

    const sent = chatCalls[0].body;
    assert.equal(chatCalls[0].catalog.fetchId, "fetch-proof-1");
    assert.equal(sent.model, "fbc/alpha");
    assert.equal(sent.stream, true);
    assert.equal(sent.tool_choice, "auto");
    assert.equal(sent.provider.data_collection, "deny");
    assert.equal(sent.temperature, undefined);
    assert.equal(sent.max_tokens, undefined);
    assert.equal(sent.max_completion_tokens, undefined);
    const meta = sent.codebuff_metadata;
    assert.equal(meta.freebuff_reasoning_effort, "high");
    assert.equal(meta.freebuff_multi_session, "1");
    assert.equal(meta.cost_mode, "free");
    assert.equal(meta.llm_step_number, "1");
    assert.equal(meta.run_id, "run-1");
    assert.equal(meta.compaction_root_run_id, "run-1");
    assert.equal(meta.compaction_root_model, "fbc/alpha");
    assert.equal(meta.freebuff_instance_id, admitCalls[0].instanceId);
    assert.match(meta.client_id, /^[a-z0-9]{8,13}$/);
    assert.match(meta.trace_session_id, /^[0-9a-f-]{36}$/);
    assert.equal(sent.messages[0].content.startsWith("You are Buffy, the coding agent behind Freebuff."), true);
    assert.ok(sent.messages[0].content.includes("You are a Cursor agent."), "Cursor instructions follow the CLI harness prompt");
    assert.ok(sent.messages[0].content.includes("# Cursor session instructions"), "Cursor instructions take precedence");
    assert.equal(tools.detectForeignClient(sent).signal, null);
    assert.equal(admitCalls.length, 1);
    assert.equal(admitCalls[0].handle, "fbc/alpha");
    assert.equal(admitCalls[0].renewalId, undefined);
    await settle();
    assert.equal(runFinishes.length, 0, "a tool-call step keeps its run open across the agent loop");
    assert.equal(runStarts.length, 1);

    // 2. Same model again: session is reused; no effort asked -> catalog default "low".
    clock += 5 * 60_000;
    chatImpl = async () => fakeUpstream(200, TEXT_SSE("fine"));
    const second = await post(engineBody({ model: "m-a", reasoning_effort: undefined, stream: false }));
    assert.equal(second.status, 200);
    const json = JSON.parse(second.text);
    assert.equal(json.object, "chat.completion");
    assert.equal(json.choices[0].message.content, "fine");
    assert.equal(json.choices[0].finish_reason, "stop");
    assert.deepEqual(json.usage, { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 });
    assert.equal(admitCalls.length, 1, "session reused");
    const meta2 = chatCalls[1].body.codebuff_metadata;
    assert.equal(meta2.freebuff_instance_id, admitCalls[0].instanceId);
    assert.equal(meta2.freebuff_reasoning_effort, "low");
    assert.equal(meta2.run_id, "run-2", "a new user prompt starts a new run");
    assert.equal(meta2.client_id !== meta.client_id, true, "client_id is per user prompt");
    assert.equal(meta2.trace_session_id, meta.trace_session_id, "trace_session_id is stable for the chat");
    assert.equal(meta2.llm_step_number, "1");
    await settle();
    assert.equal(runFinishes.length, 2);
    assert.equal(runFinishes[0].runId, "run-1");
    assert.equal(runFinishes[0].status, "completed");
    assert.equal(runFinishes[0].totalSteps, 1);
    assert.equal("errorMessage" in runFinishes[0], false);
    assert.equal(runFinishes[1].runId, "run-2");
    assert.equal(runFinishes[1].status, "completed");
    assert.ok(telemetryRefreshes >= 2, "each completed turn refreshes the panel snapshot");

    // 3. While the model stays in use, near expiry the same instance is renewed, not re-admitted.
    //    Used every 14 minutes: a session idle for 15 minutes is released (F11).
    for (const [mins, text] of [[14, "warm-1"], [14, "warm-2"]]) {
      clock += mins * 60_000;
      chatImpl = async () => fakeUpstream(200, TEXT_SSE(text));
      const warm = await post(engineBody({ model: "m-a", reasoning_effort: "low" }));
      assert.equal(warm.status, 200);
      assert.equal(admitCalls.length, 1, "lease still has 15 minutes or more: no renewal yet");
    }
    clock += 14 * 60_000; // t0 + 47 min: 13 min left on the lease, used 14 min ago
    chatImpl = async () => fakeUpstream(200, TEXT_SSE("still"));
    const third = await post(engineBody({ model: "m-a", reasoning_effort: "minimal" }));
    assert.equal(third.status, 200);
    assert.equal(admitCalls.length, 2, "renewal is one admission call");
    assert.equal(admitCalls[1].renewalId !== undefined, true, "renewal header set");
    assert.equal(admitCalls[1].instanceId, admitCalls[0].instanceId, "same instance renewed");
    assert.equal(chatCalls[4].body.codebuff_metadata.freebuff_reasoning_effort, "minimal");
    assert.equal(chatCalls[4].body.codebuff_metadata.freebuff_instance_id, admitCalls[0].instanceId);
    assert.equal(endCalls.length, 0);
    await settle();

    // 4. An effort the model does not offer is refused before any upstream call.
    const before = admitCalls.length + chatCalls.length;
    const badEffort = await post(engineBody({ model: "m-a", reasoning_effort: "medium" }));
    assert.equal(badEffort.status, 400);
    assert.match(JSON.parse(badEffort.text).error.message, /does not reason at "medium"/);
    assert.equal(admitCalls.length + chatCalls.length, before);

    // 5. A model with no published effort sends no freebuff_reasoning_effort; a session the
    //    server ended (409) is replaced once and the chat retried.
    let betaCalls = 0;
    chatImpl = async (sentBody) => {
      if (sentBody.model === "fbc/beta") {
        betaCalls += 1;
        if (betaCalls === 1) return fakeUpstream(409, JSON.stringify({ error: "session_superseded", message: "Session was superseded" }));
      }
      return fakeUpstream(200, TEXT_SSE("ok"));
    };
    const beta = await post(engineBody({ model: "m-b", reasoning_effort: "high" }));
    assert.equal(beta.status, 200);
    assert.equal(parseChunks(beta.text).map((c) => c.choices?.[0]?.delta?.content || "").join(""), "ok");
    const betaAdmits = admitCalls.filter((call) => call.handle === "fbc/beta");
    assert.equal(betaAdmits.length, 2, "re-admitted once after 409");
    assert.notEqual(betaAdmits[0].instanceId, betaAdmits[1].instanceId);
    const betaChats = chatCalls.filter((call) => call.body.model === "fbc/beta");
    assert.equal(betaChats.length, 2);
    assert.equal(betaChats[0].body.codebuff_metadata.freebuff_reasoning_effort, undefined);
    assert.equal(betaChats[1].body.codebuff_metadata.freebuff_instance_id, betaAdmits[1].instanceId);
    await settle();
    assert.ok(endCalls.includes(betaAdmits[0].instanceId), "superseded session ended");
    assert.equal(runFinishes.some((f) => f.errorMessage === "session replaced"), false, "a replaced session keeps the same run");
    assert.equal(betaChats[0].body.codebuff_metadata.run_id, betaChats[1].body.codebuff_metadata.run_id, "retry keeps the run id");
    assert.equal(runFinishes.filter((f) => f.runId === runStarts[runStarts.length - 1]).length, 1);
    assert.equal(runFinishes.filter((f) => f.runId === runStarts[runStarts.length - 1])[0].status, "completed");

    // 6. Upstream 429 comes back as 429 with its message; the run is finished failed.
    chatImpl = async () => fakeUpstream(429, JSON.stringify({ error: "rate_limited", message: "Daily free limit reached" }));
    const limited = await post(engineBody({ model: "m-c" }));
    assert.equal(limited.status, 429);
    assert.match(JSON.parse(limited.text).error.message, /Freebuff refused \(429\)/);
    await settle();
    assert.ok(runFinishes.some((f) => f.status === "failed" && /Daily free limit/.test(f.errorMessage)));

    // 7. A stream cut before finish/DONE is an error frame, never a silent success.
    chatImpl = async () => fakeUpstream(200, sseText([": connected", JSON.stringify({ choices: [{ index: 0, delta: { content: "half" }, finish_reason: null }] })]));
    const cut = await post(engineBody({ model: "m-c" }));
    assert.equal(cut.status, 200);
    const cutChunks = cut.text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
    assert.ok(cutChunks.some((p) => p !== "[DONE]" && /connection closed before Freebuff finished/.test(JSON.parse(p).error?.message || "")));
    assert.equal(cutChunks[cutChunks.length - 1], "[DONE]");
    assert.equal(cut.text.includes('"finish_reason":"stop"'), false);

    // 8. Locked, paid (premium) and unknown models are refused locally.
    const locked = await post(engineBody({ model: "m-locked" }));
    assert.equal(locked.status, 400);
    assert.match(JSON.parse(locked.text).error.message, /Delta Locked/);
    const beforePaid = admitCalls.length + chatCalls.length + runStarts.length;
    const paid = await post(engineBody({ model: "m-paid" }));
    assert.equal(paid.status, 400);
    assert.match(JSON.parse(paid.text).error.message, /paid model/);
    assert.equal(admitCalls.length + chatCalls.length + runStarts.length, beforePaid, "no upstream call for a paid model");
    const unknown = await post(engineBody({ model: "m-nope" }));
    assert.equal(unknown.status, 400);
    assert.match(JSON.parse(unknown.text).error.message, /Unknown Freebuff model/);

    // 9. Health reports the held sessions without secrets.
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.transport, "freebuff-desktop");
    assert.ok(Array.isArray(health.sessions) && health.sessions.length >= 2);
    assert.ok(!JSON.stringify(health).includes("tok-secret"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- rows from the catalog ----------------------------------------------------

await check("F6 Freebuff rows store only published windows and efforts, and hide locked or removed models", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-freebuff-rows-"));
  const db = new DatabaseSync(path.join(dir, "proof.db"));
  try {
    db.exec(`create table model_configs (
      model_hash text primary key, sort_order integer, display_name text, model_type text,
      base_url text, use_full_url integer, api_key text, tooltip_data text, model_id text,
      reasoning_effort text, openai_endpoint text, openai_extra_params_enabled integer,
      openai_extra_params_json text, custom_headers_enabled integer, custom_headers_json text,
      anthropic_extra_params_enabled integer, anthropic_extra_params_json text,
      context_window_tokens integer, max_completion_tokens integer, anthropic_max_tokens integer,
      anthropic_thinking_effort text, thinking_budget_tokens integer, created_at_ms integer,
      updated_at_ms integer, group_name text, hidden integer default 0, reasoning_levels_json text,
      context_options_json text)`);
    const catalog = fakeCatalog();
    const desired = rowsMod.desiredFreebuffRows(catalog.rows);
    assert.deepEqual(desired.map((row) => row.modelId), ["m-a", "m-b", "m-c"], "free open rows only (no locked, no paid), catalog order");
    const alpha = desired.find((row) => row.modelId === "m-a");
    const beta = desired.find((row) => row.modelId === "m-b");
    assert.equal(alpha.context, 777000);
    assert.deepEqual(JSON.parse(alpha.levels), { levels: ["minimal", "low", "high", "max"], default: "low" });
    assert.equal(alpha.defaultEffort, "low");
    assert.equal(beta.context, null, "no contextWindow in the catalog -> no window stored");
    assert.equal(beta.levels, null, "no efforts in the catalog -> no levels stored");
    assert.equal(beta.defaultEffort, null);
    assert.equal(desired.find((row) => row.modelId === "m-c").levels, null, "no efforts published -> null levels");

    let result = rowsMod.reconcileFreebuffRows(db, { rows: desired });
    assert.equal(result.added.length, 3);
    const get = (id) => db.prepare("select * from model_configs where model_id = ? and hidden = 0").get(id);
    const rowA = get("m-a");
    assert.equal(rowA.context_window_tokens, 777000);
    assert.equal(rowA.group_name, "Freebuff");
    assert.equal(rowA.base_url, rowsMod.FREEBUFF_BASE_URL);
    assert.equal(rowA.openai_endpoint, rowsMod.FREEBUFF_ENDPOINT);
    assert.equal(rowA.api_key, rowsMod.FREEBUFF_API_KEY);
    assert.equal(rowA.reasoning_effort, "low");
    assert.equal(rowA.reasoning_levels_json, JSON.stringify({ levels: ["minimal", "low", "high", "max"], default: "low" }));
    assert.equal(rowA.max_completion_tokens, null);
    assert.equal(get("m-b").context_window_tokens, null);
    assert.equal(get("m-b").reasoning_levels_json, null);
    assert.equal(get("m-b").reasoning_effort, null);
    assert.equal(db.prepare("select count(*) as n from model_configs").get().n, 3, "locked and paid rows are not inserted");

    // Second sync with the same catalog changes nothing.
    result = rowsMod.reconcileFreebuffRows(db, { rows: rowsMod.desiredFreebuffRows(catalog.rows) });
    assert.equal(result.kept.length, 3);
    assert.equal(result.added.length + result.updated.length, 0);

    // Rename keeps the hash; a removed model is hidden and shown again when it returns.
    const renamed = catalog.rows.map((row) => (row.key === "m-a" ? { ...row, displayName: "Alpha Renamed" } : row));
    result = rowsMod.reconcileFreebuffRows(db, { rows: rowsMod.desiredFreebuffRows(renamed.filter((row) => row.key !== "m-b")) });
    assert.deepEqual(result.renamed, [rowA.model_hash]);
    assert.equal(get("m-a").model_hash, rowA.model_hash, "rename keeps the row hash");
    assert.equal(get("m-a").display_name, "Alpha Renamed");
    assert.deepEqual(db.prepare("select model_id from model_configs where hidden = 1").all().map((row) => row.model_id), ["m-b"]);
    const hiddenB = db.prepare("select * from model_configs where model_id = 'm-b'").get();
    assert.equal(hiddenB.hidden, 1);
    result = rowsMod.reconcileFreebuffRows(db, { rows: rowsMod.desiredFreebuffRows(renamed) });
    assert.ok(result.shown.includes(hiddenB.model_hash), "returning model is shown again, same hash");
    assert.equal(get("m-b").model_hash, hiddenB.model_hash);

    // A model that turns paid (premium: true, access still open) is hidden too.
    assert.equal(rowsMod.isFreeOpenRow({ access: "open", premium: true }), false);
    const paidOut = rowsMod.reconcileFreebuffRows(db, { rows: rowsMod.desiredFreebuffRows(renamed.map((row) => (row.key === "m-a" ? { ...row, premium: true } : row))) });
    assert.deepEqual(paidOut.hidden, [rowA.model_hash], "paid model is hidden");
    assert.equal(db.prepare("select hidden from model_configs where model_hash = ?").get(rowA.model_hash).hidden, 1);

    // A catalog with only locked rows hides every other Freebuff row.
    result = rowsMod.reconcileFreebuffRows(db, { rows: rowsMod.desiredFreebuffRows(catalog.rows.filter((row) => row.access !== "open")) });
    assert.equal(result.hidden.length, 2);
    assert.equal(db.prepare("select count(*) as n from model_configs where hidden = 0").get().n, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the panel section ----------------------------------------------------------

await check("F7 the panel shows Freebuff usage, keeps the refresh button before the first read, and posts the refresh route", async () => {
  const require = createRequire(import.meta.url);
  const panel = require(path.join(here, "flash-switch", "control.js"));
  const base = { on: true, error: "", nonce: "n", skillCap: null, supervisor: null };
  const control = (freebuff) => ({ accounts: [], go: [], active: "", routing: { claude: "order", go: "order" }, freebuff });
  const empty = panel.panelHtml({ ...base, control: control(null) });
  assert.ok(empty.includes('id="freebuff"'), "Freebuff section is always rendered");
  assert.ok(empty.includes('id="freebuff-refresh"'), "refresh button shows before the first snapshot");
  const snapshot = {
    at: "2026-12-27T03:00:00.000Z",
    email: "owner@example.com",
    error: "",
    session: accounts.summarizeSession({ status: "active", accessTier: "full", freebucks: { balance: 150, daily: { limit: 150, spent: 3, remaining: 147 } }, freeWindows: { dayUsed: 1, dayLimit: 5, weekUsed: 2, weekLimit: 14, monthUsed: 4, monthLimit: 40 } }),
    usage: accounts.summarizeUsage({ recent: { days: 7, messages: 388, inputTokens: 65678415, cacheReadTokens: 64194048, outputTokens: 472123, totalTokens: 66150538 }, sessionsByModel: [{ model: "deepseek/deepseek-v4-flash", sessions: 3, units: 3 }], lifetime: { totalTokens: 1 } }),
    catalog: { rows: 14, open: 10 },
  };
  const filled = panel.panelHtml({ ...base, control: control(snapshot) });
  assert.ok(filled.includes('id="freebuff-refresh"'));
  assert.ok(filled.includes("Freebucks: <strong>150</strong>"));
  assert.ok(filled.includes("1/5"));
  assert.ok(filled.includes("388 messages"));
  const lockedHtml = panel.panelHtml({ ...base, on: false, control: control(null) });
  assert.match(lockedHtml, /id="freebuff-refresh" disabled/);
  const posted = [];
  await panel.applyMessage({ type: "freebuff-refresh" }, { postControl: async (route, body) => { posted.push([route, body]); } });
  assert.deepEqual(posted, [["/control/freebuff/refresh", {}]]);
});

// ---- fixes found in the 2026-12-27 self-review -------------------------------

const parseChunks = (text) => text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).filter((p) => p !== "[DONE]").map((p) => JSON.parse(p));

async function spinTransport(fb, now) {
  const server = transport.startFreebuffTransport(0, { fb, now, log: () => {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body) => {
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  return { server, base, post };
}

await check("F8 CLI-shaped upstream calls run against a loopback server (Node fallback when Bun is absent)", async () => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const sendJson = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && req.url === "/api/v1/freebuff/models") {
      const other = String(req.headers.authorization || "").includes("tok-other");
      sendJson(200, other
        ? {
          fetchId: "fetch-local-2",
          version: "proof-local-other",
          refreshAt: Date.now() + 600_000,
          rows: [{ key: "m-other", handle: "fbc/other-v1", displayName: "Other One", access: "open", premium: false, contextWindow: 65536, efforts: ["high"], defaultEffort: "high", sortOrder: 1 }],
        }
        : {
          fetchId: "fetch-local-1",
          version: "proof-local",
          refreshAt: Date.now() + 600_000,
          rows: [{ key: "m-local", handle: "fbc/local-v1", displayName: "Local One", access: "open", premium: false, contextWindow: 123456, efforts: ["low", "high"], defaultEffort: "low", sortOrder: 1 }],
        });
    } else if (req.method === "POST" && req.url === "/api/v1/freebuff/session/admission") {
      sendJson(200, {
        status: "active",
        instanceId: req.headers["x-freebuff-instance-id"] || "inst-x",
        admittedAt: "2026-12-27T03:00:00.000Z",
        expiresAt: "2026-12-27T04:00:00.000Z",
      });
    } else if (req.method === "GET" && req.url === "/api/v1/freebuff/session") {
      sendJson(200, { status: "none", freebucks: { balance: 1 }, freeWindows: { dayUsed: 0, dayLimit: 1 } });
    } else if (req.method === "GET" && req.url === "/api/v1/freebuff/usage-summary") {
      sendJson(200, { recent: { days: 7, messages: 1, totalTokens: 3 } });
    } else if (req.method === "POST" && req.url === "/api/v1/agent-runs") {
      const parsed = JSON.parse(body || "{}");
      sendJson(200, parsed.action === "START" ? { runId: "run-local-1" } : { ok: true });
    } else if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    } else if (req.method === "DELETE" && req.url === "/api/v1/freebuff/session") {
      sendJson(200, { status: "ended" });
    } else {
      sendJson(404, { error: "not found" });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const oldBase = process.env.FLASH_FREEBUFF_API_BASE;
  const oldBun = process.env.FLASH_FREEBUFF_BUN;
  process.env.FLASH_FREEBUFF_API_BASE = base;
  process.env.FLASH_FREEBUFF_BUN = path.join(os.tmpdir(), `flash-no-bun-${Date.now()}.exe`);
  try {
    const fresh = await import(`./freebuff-accounts.mjs?upstream-proof=${Date.now()}`);
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    const account = { token: "tok-local", userId: "u-local", email: "u@example.com", installId: "inst-local", keyId: "key-local", privateKey, clientVersion: "0.0.1-proof" };
    const cat = await fresh.getCatalog({ account });
    assert.equal(cat.fetchId, "fetch-local-1");
    assert.equal(cat.rows.length, 1);
    const catalogReq = requests.find((r) => r.url === "/api/v1/freebuff/models");
    assert.equal(catalogReq.headers["x-freebuff-client"], "cli");
    assert.equal(catalogReq.headers["x-freebuff-catalog-protocol"], "1");
    assert.equal(catalogReq.headers["x-freebuff-device-key"], undefined, "CLI catalog GET carries no device signature");
    assert.equal(catalogReq.headers["x-freebuff-catalog-fetch"], undefined, "catalog GET carries no fetch id header");
    assert.equal(await fresh.getCatalog({ account }), cat, "catalog reused from cache");
    assert.equal(requests.filter((r) => r.url === "/api/v1/freebuff/models").length, 1);
    await fresh.getCatalog({ account, force: true });
    assert.equal(requests.filter((r) => r.url === "/api/v1/freebuff/models").length, 2, "force re-reads the catalog");
    const accountOther = { ...account, token: "tok-other", userId: "u-other" };
    const catOther = await fresh.getCatalog({ account: accountOther });
    assert.equal(catOther.fetchId, "fetch-local-2", "another account never reuses the previous account's catalog cache");
    assert.equal(catOther.rows[0].key, "m-other");
    assert.equal(requests.filter((r) => r.url === "/api/v1/freebuff/models").length, 3);
    assert.equal(await fresh.getCatalog({ account: accountOther }), catOther, "the same account reuses its catalog cache");
    const catBack = await fresh.getCatalog({ account });
    assert.equal(catBack.fetchId, "fetch-local-1");
    assert.equal(requests.filter((r) => r.url === "/api/v1/freebuff/models").length, 4, "switching back fetches again");
    const admit = await fresh.admitSession(account, { handle: "fbc/local-v1", instanceId: "cli:inst-abc", catalog: cat });
    assert.equal(admit.httpStatus, 200);
    const admitReq = requests.find((r) => r.url === "/api/v1/freebuff/session/admission");
    assert.equal(admitReq.headers.authorization, "Bearer tok-local");
    assert.equal(admitReq.headers["x-freebuff-device-key"], "key-local");
    assert.ok(admitReq.headers["x-freebuff-device-sig"]);
    assert.equal(admitReq.headers["x-freebuff-catalog-fetch"], "fetch-local-1");
    assert.equal(admitReq.headers["x-freebuff-client"], undefined, "CLI admission sends no x-freebuff-client");
    assert.equal(admitReq.headers["x-freebuff-client-version"], "0.2.39");
    assert.equal(admitReq.headers["x-freebuff-desktop-attempt-id"], "inst-abc");
    assert.ok(String(admitReq.headers["x-freebuff-env"] || "").startsWith("v1;"));
    assert.equal(requests.filter((r) => r.url === "/api/v1/freebuff/session" && r.method === "GET").length >= 2, true, "CLI session preflight reads ran");
    assert.equal((await fresh.sessionStatus(account, cat, { instanceId: "cli:inst-abc" })).status, 200);
    assert.equal((await fresh.sessionHeartbeat(account, "cli:inst-abc", cat)).status, 200);
    const beatReq = requests.filter((r) => r.url === "/api/v1/freebuff/session").at(-1);
    assert.equal(beatReq.headers["x-freebuff-heartbeat"], "1");
    assert.equal(beatReq.headers["x-freebuff-instance-id"], "cli:inst-abc");
    assert.equal(beatReq.headers["x-freebuff-catalog-fetch"], "fetch-local-1");
    assert.ok(beatReq.headers["x-freebuff-device-sig"]);
    assert.equal((await fresh.usageSummary(account)).status, 200);
    const run = await fresh.startAgentRun(account);
    assert.equal(run.runId, "run-local-1");
    const runReq = requests.find((r) => r.url === "/api/v1/agent-runs");
    assert.equal(JSON.parse(runReq.body).agentId, "base3-free-catalog");
    const stream = await fresh.openChatStream(account, { body: JSON.stringify({ model: "fbc/local-v1" }), catalog: cat });
    assert.equal(stream.status, 200);
    const text = (await stream.readAll()).toString("utf8");
    assert.ok(text.includes('"content":"hi"'), "chat SSE body streamed through");
    const chatReq = requests.find((r) => r.url === "/api/v1/chat/completions");
    assert.ok(String(chatReq.headers["user-agent"] || "").startsWith("ai-sdk/openai-compatible/"), "CLI AI SDK user agent");
    assert.ok(String(chatReq.headers["user-agent"]).endsWith("runtime/browser"));
    assert.equal(chatReq.headers.authorization, "Bearer tok-local");
    assert.equal(chatReq.headers["x-freebuff-catalog-fetch"], "fetch-local-1");
    assert.equal(chatReq.headers["x-freebuff-client-version"], "0.2.39");
    assert.ok(chatReq.headers["x-freebuff-device-sig"]);
    assert.equal(chatReq.headers["user-agent"], await fresh.chatUserAgent());
    await fresh.finishAgentRun(account, "run-local-1", { status: "completed" });
    const del = await fresh.endSession(account, "cli:inst-abc", cat, Date.parse(admit.json.admittedAt));
    assert.equal(del.status, 200);
    const delReq = requests.find((r) => r.method === "DELETE");
    assert.equal(delReq.headers["x-freebuff-instance-id"], "cli:inst-abc");
    assert.equal(delReq.headers["x-freebuff-client-version"], "0.2.39");
    assert.equal(delReq.headers["x-freebuff-env"], admitReq.headers["x-freebuff-env"]);
    const redacted = fresh.redactFreebuff("Bearer tok-local and key-local", account);
    assert.ok(!redacted.includes("tok-local"));
    assert.ok(!redacted.includes("key-local"));
  } finally {
    if (oldBase === undefined) delete process.env.FLASH_FREEBUFF_API_BASE;
    else process.env.FLASH_FREEBUFF_API_BASE = oldBase;
    if (oldBun === undefined) delete process.env.FLASH_FREEBUFF_BUN;
    else process.env.FLASH_FREEBUFF_BUN = oldBun;
    await new Promise((resolve) => server.close(resolve));
  }
});

await check("F9 a stale-catalog admission refreshes the row and the chat uses the new handle and catalog", async () => {
  const clock = Date.parse("2026-12-27T03:00:00.000Z");
  const now = () => clock;
  const cat1 = fakeCatalog();
  const rows2 = cat1.rows.map((row) => (row.key === "m-a" ? { ...row, handle: "fbc/alpha-v2" } : row));
  const cat2 = { fetchId: "fetch-proof-2", rows: rows2, byKey: new Map(rows2.map((row) => [row.key, row])), fetchedAt: clock, version: "proof2", refreshAt: 0 };
  let current = cat1;
  let staleOnce = true;
  let forced = 0;
  const admitCalls = [];
  const chatCalls = [];
  const fb = {
    refreshTelemetry: async () => null,
    hasFreebuffVault: () => true,
    loadAccount: async () => ({ token: "tok-secret", userId: "user-1", email: "owner@example.com", installId: "inst-1", clientVersion: "9.9.9-proof" }),
    getCatalog: async (opts = {}) => {
      if (opts.force) {
        forced += 1;
        current = cat2;
      }
      return current;
    },
    catalogCached: () => current,
    admitSession: async (account, args) => {
      admitCalls.push(args);
      if (staleOnce) {
        staleOnce = false;
        return { httpStatus: 409, json: { error: "freebuff_catalog_stale" }, text: "" };
      }
      if (args.handle !== current.byKey.get("m-a").handle) {
        return { httpStatus: 409, json: { error: "freebuff_catalog_stale" }, text: "" };
      }
      return { httpStatus: 200, json: { status: "active", instanceId: args.instanceId, admittedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + 3_600_000).toISOString() }, text: "" };
    },
    endSession: async () => ({ status: 200, text: "{}" }),
    startAgentRun: async () => ({ httpStatus: 200, runId: "run-stale-1", text: "{}" }),
    finishAgentRun: async () => ({ httpStatus: 200, text: "{}" }),
    openChatStream: async (account, { body, catalog }) => {
      chatCalls.push({ body: JSON.parse(body), catalog });
      return fakeUpstream(200, TEXT_SSE("fresh"));
    },
  };
  const { server, base, post } = await spinTransport(fb, now);
  try {
    const res = await post(engineBody({ model: "m-a", reasoning_effort: "high" }));
    assert.equal(res.status, 200, res.text.slice(0, 300));
    assert.equal(parseChunks(res.text).map((c) => c.choices?.[0]?.delta?.content || "").join(""), "fresh");
    assert.ok(forced >= 1, "catalog was force-refreshed");
    assert.equal(admitCalls.length, 2, "stale admission retried once with the fresh catalog");
    assert.equal(admitCalls[0].catalog.fetchId, "fetch-proof-1");
    assert.equal(admitCalls[0].handle, "fbc/alpha");
    assert.equal(admitCalls[1].catalog.fetchId, "fetch-proof-2");
    assert.equal(admitCalls[1].handle, "fbc/alpha-v2", "retry admits the fresh handle");
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0].body.model, "fbc/alpha-v2", "chat requests the fresh handle");
    assert.equal(chatCalls[0].body.codebuff_metadata.compaction_root_model, "fbc/alpha-v2");
    assert.equal(chatCalls[0].catalog.fetchId, "fetch-proof-2", "chat signs with the fresh fetchId");
    const health = await (await fetch(`${base}/health`)).json();
    assert.ok(health.sessions.some((s) => s.key === "m-a" && s.handle === "fbc/alpha-v2"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await check("F10 409 session_limit_reached is surfaced without dropping or re-admitting the session", async () => {
  const clock = Date.parse("2026-12-27T03:00:00.000Z");
  const now = () => clock;
  const catalog = fakeCatalog();
  const admitCalls = [];
  const chatCalls = [];
  const fb = {
    refreshTelemetry: async () => null,
    hasFreebuffVault: () => true,
    loadAccount: async () => ({ token: "tok-secret", userId: "user-1", email: "owner@example.com", installId: "inst-1", clientVersion: "9.9.9-proof" }),
    getCatalog: async () => catalog,
    catalogCached: () => catalog,
    admitSession: async (account, args) => {
      admitCalls.push(args);
      return { httpStatus: 200, json: { status: "active", instanceId: args.instanceId, admittedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + 3_600_000).toISOString() }, text: "" };
    },
    endSession: async () => ({ status: 200, text: "{}" }),
    startAgentRun: async () => ({ httpStatus: 200, runId: "run-limit-1", text: "{}" }),
    finishAgentRun: async () => ({ httpStatus: 200, text: "{}" }),
    openChatStream: async (account, { body }) => {
      chatCalls.push(JSON.parse(body));
      return fakeUpstream(409, JSON.stringify({ error: "session_limit_reached", status: "session_limit_reached", message: "Daily free limit reached" }));
    },
  };
  const { server, base, post } = await spinTransport(fb, now);
  try {
    const res = await post(engineBody({ model: "m-c" }));
    assert.equal(res.status, 409);
    assert.match(JSON.parse(res.text).error.message, /Freebuff refused \(409\)/);
    assert.equal(admitCalls.length, 1, "no second admission for a limit refusal");
    assert.equal(chatCalls.length, 1, "no chat retry for a limit refusal");
    const health = await (await fetch(`${base}/health`)).json();
    assert.ok(health.sessions.some((s) => s.key === "m-c"), "session is kept");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await check("F11 idle sessions are released after 15 minutes and a full slot list evicts the least-used idle session (with admittedAt)", async () => {
  let clock = Date.parse("2026-12-27T03:00:00.000Z");
  const now = () => clock;
  const catalog = fakeCatalog();
  const active = new Map();
  const admitCalls = [];
  const endCalls = [];
  let runSeq = 0;
  const fb = {
    refreshTelemetry: async () => null,
    hasFreebuffVault: () => true,
    loadAccount: async () => ({ token: "tok-secret", userId: "user-1", email: "owner@example.com", installId: "inst-1", clientVersion: "9.9.9-proof" }),
    getCatalog: async () => catalog,
    catalogCached: () => catalog,
    admitSession: async (account, args) => {
      admitCalls.push(args);
      if (active.size >= 1) return { httpStatus: 409, json: { status: "purchase_capacity", message: "No free slots", slotLimit: 1 }, text: "" };
      const admittedAt = new Date(now()).toISOString();
      active.set(args.instanceId, { handle: args.handle, admittedAt });
      return { httpStatus: 200, json: { status: "active", instanceId: args.instanceId, admittedAt, expiresAt: new Date(now() + 3_600_000).toISOString() }, text: "" };
    },
    endSession: async (account, instanceId, cat, admittedAt) => {
      endCalls.push({ instanceId, admittedAt });
      // The real DELETE takes a round trip: the slot frees only when it answers.
      await new Promise((resolve) => setTimeout(resolve, 25));
      active.delete(instanceId);
      return { status: 200, text: "{}" };
    },
    startAgentRun: async () => { runSeq += 1; return { httpStatus: 200, runId: `run-cap-${runSeq}`, text: "{}" }; },
    finishAgentRun: async () => ({ httpStatus: 200, text: "{}" }),
    openChatStream: async () => fakeUpstream(200, TEXT_SSE("ok")),
  };
  const { server, base, post } = await spinTransport(fb, now);
  try {
    // 1. m-a admitted and used at t0.
    const first = await post(engineBody({ model: "m-a" }));
    assert.equal(first.status, 200);
    assert.equal(admitCalls.length, 1);
    const instA = admitCalls[0].instanceId;
    const admittedA = Date.parse(active.get(instA).admittedAt);
    assert.equal(active.size, 1);
    // 2. Sixteen minutes later m-a is idle: it is released before m-b is admitted.
    clock += 16 * 60_000;
    const second = await post(engineBody({ model: "m-b" }));
    assert.equal(second.status, 200, second.text.slice(0, 300));
    assert.ok(endCalls.some((call) => call.instanceId === instA && call.admittedAt === admittedA), "idle m-a ended with admittedAt");
    assert.equal(admitCalls.filter((call) => call.handle === "fbc/beta").length, 1, "m-b admitted on first try after the idle release");
    assert.equal(active.size, 1);
    const instB = admitCalls[admitCalls.length - 1].instanceId;
    const admittedB = Date.parse(active.get(instB).admittedAt);
    // 3. One minute later m-b is still idle (not expired) and the server is full: admission fails
    //    with purchase_capacity; the transport evicts the least-used idle session and retries once.
    clock += 60_000;
    const alphaBefore = admitCalls.filter((call) => call.handle === "fbc/alpha").length;
    const third = await post(engineBody({ model: "m-a" }));
    assert.equal(third.status, 200, third.text.slice(0, 300));
    assert.ok(endCalls.some((call) => call.instanceId === instB && call.admittedAt === admittedB), "LRU m-b ended with admittedAt");
    assert.equal(admitCalls.filter((call) => call.handle === "fbc/alpha").length, alphaBefore + 2, "one capacity refusal then one success");
    assert.equal(active.size, 1);
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual(health.sessions.map((s) => s.key), ["m-a"], "only the active model's session is held");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await check("F12 an explicit refresh forces the catalog read", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-freebuff-refresh-"));
  const db = new DatabaseSync(path.join(dir, "proof.db"));
  try {
    db.exec(`create table model_configs (
      model_hash text primary key, sort_order integer, display_name text, model_type text,
      base_url text, use_full_url integer, api_key text, tooltip_data text, model_id text,
      reasoning_effort text, openai_endpoint text, openai_extra_params_enabled integer,
      openai_extra_params_json text, custom_headers_enabled integer, custom_headers_json text,
      anthropic_extra_params_enabled integer, anthropic_extra_params_json text,
      context_window_tokens integer, max_completion_tokens integer, anthropic_max_tokens integer,
      anthropic_thinking_effort text, thinking_budget_tokens integer, created_at_ms integer,
      updated_at_ms integer, group_name text, hidden integer default 0, reasoning_levels_json text,
      context_options_json text)`);
    const calls = [];
    const freshCatalog = { ...fakeCatalog(), rows: [...fakeCatalog().rows, { key: "m-new", handle: "fbc/new", displayName: "New Open", access: "open", premium: false, contextWindow: 64000, efforts: ["high"], defaultEffort: "high", sortOrder: 40 }] };
    freshCatalog.byKey = new Map(freshCatalog.rows.map((row) => [row.key, row]));
    const result = await rowsMod.syncFreebuffRows({
      dbPath: path.join(dir, "proof.db"),
      catalog: fakeCatalog(),
      forceCatalog: true,
      fetchCatalog: async (opts = {}) => { calls.push(opts); return freshCatalog; },
      hasVault: () => true,
      log: () => {},
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1, "a forced refresh calls the catalog fetch");
    assert.equal(calls[0].force, true, "the fetch is forced past the cache");
    assert.equal(result.rows, 4, "rows were reconciled from the freshly read catalog");
    const plain = await rowsMod.syncFreebuffRows({ dbPath: path.join(dir, "proof.db"), catalog: freshCatalog, log: () => {} });
    assert.equal(plain.kept.length, 4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await check("F13 one agent run per prompt across steps, heartbeat while held, new prompt starts a new run", async () => {
  let clock = Date.parse("2026-12-27T03:00:00.000Z");
  const now = () => clock;
  const catalog = fakeCatalog();
  const runStarts = [];
  const runFinishes = [];
  const chatCalls = [];
  const beats = [];
  const endCalls = [];
  let heldInstance = "";
  let chatImpl = null;
  const fb = {
    refreshTelemetry: async () => null,
    hasFreebuffVault: () => true,
    loadAccount: async () => ({ token: "tok-secret", userId: "user-1", email: "owner@example.com", installId: "inst-1", clientVersion: "9.9.9-proof" }),
    getCatalog: async () => catalog,
    catalogCached: () => catalog,
    admitSession: async (account, args) => { heldInstance = args.instanceId; return { httpStatus: 200, json: { status: "active", instanceId: args.instanceId, admittedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + 3_600_000).toISOString() }, text: "" }; },
    endSession: async (account, instanceId) => { endCalls.push(instanceId); return { status: 200, text: "{}" }; },
    sessionHeartbeat: async (account, instanceId, cat) => { beats.push({ instanceId, fetchId: cat?.fetchId }); return { status: 200, json: { status: "active" } }; },
    startAgentRun: async () => { const runId = `run-${runStarts.length + 1}`; runStarts.push(runId); return { httpStatus: 200, runId, text: "{}" }; },
    finishAgentRun: async (account, runId, opts) => { runFinishes.push({ runId, ...opts }); return { httpStatus: 200, text: "{}" }; },
    openChatStream: async (account, { body }) => { const parsed = JSON.parse(body); chatCalls.push(parsed); return chatImpl(parsed); },
  };
  const server = transport.startFreebuffTransport(0, { fb, now, heartbeatMs: 20, log: () => {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body) => {
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const toolHistory = [
    { role: "system", content: "Engine system." },
    { role: "user", content: "First ask." },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: JSON.stringify({ path: "C:/x.ts" }) } }] },
    { role: "tool", tool_call_id: "call_1", content: "file text" },
  ];
  try {
    chatImpl = async () => fakeUpstream(200, TOOL_SSE);
    const step1 = await post(engineBody({ model: "m-a", messages: toolHistory.slice(0, 2) }));
    assert.equal(step1.status, 200);
    assert.match(step1.text, /"finish_reason":"tool_calls"/);
    chatImpl = async () => fakeUpstream(200, TEXT_SSE("done"));
    const step2 = await post(engineBody({ model: "m-a", messages: toolHistory }));
    assert.equal(step2.status, 200);
    await settle();
    assert.equal(runStarts.length, 1, "one START for both steps of the prompt");
    assert.equal(chatCalls.length, 2);
    assert.ok(chatCalls[0].messages[0].content.startsWith("You are Buffy, the coding agent behind Freebuff."), "CLI harness prompt is the system message");
    assert.ok(chatCalls[0].messages[0].content.includes("\n\nEngine system."), "Cursor instructions follow the CLI harness prompt");
    assert.equal(chatCalls[0].codebuff_metadata.llm_step_number, "1");
    assert.equal(chatCalls[1].codebuff_metadata.llm_step_number, "2", "llm_step_number increments across steps");
    assert.equal(chatCalls[1].codebuff_metadata.run_id, "run-1");
    assert.equal(chatCalls[1].codebuff_metadata.client_id, chatCalls[0].codebuff_metadata.client_id);
    assert.equal(chatCalls[1].codebuff_metadata.trace_session_id, chatCalls[0].codebuff_metadata.trace_session_id);
    assert.equal(runFinishes.length, 1, "the run finishes once, after the final step");
    assert.equal(runFinishes[0].runId, "run-1");
    assert.equal(runFinishes[0].status, "completed");
    assert.equal(runFinishes[0].totalSteps, 2);
    assert.deepEqual(runFinishes[0].steps.map((s) => s.stepNumber), [1, 2]);
    assert.ok(runFinishes[0].steps.every((s) => s.id && s.startTime && s.status === "completed" && s.messageId === null));
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.ok(beats.length >= 1, "held session is heartbeated");
    assert.equal(beats[0].instanceId, heldInstance);
    clock += 16 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(endCalls.includes(heldInstance), "heartbeat tick releases a session idle for 15 minutes");

    chatImpl = async () => fakeUpstream(200, TEXT_SSE("new"));
    const fresh = await post(engineBody({ model: "m-a", messages: [{ role: "system", content: "Engine system." }, { role: "user", content: "Different question." }] }));
    assert.equal(fresh.status, 200);
    await settle();
    assert.equal(runStarts.length, 2);
    assert.equal(chatCalls[2].codebuff_metadata.run_id, "run-2");
    assert.notEqual(chatCalls[2].codebuff_metadata.client_id, chatCalls[0].codebuff_metadata.client_id);
    assert.notEqual(chatCalls[2].codebuff_metadata.trace_session_id, chatCalls[0].codebuff_metadata.trace_session_id);
    assert.equal(runFinishes.length, 2);
    assert.equal(runFinishes[1].runId, "run-2");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await check("F14 switching the signed-in account drops the old session and run ids instead of reusing them", async () => {
  const clock = Date.parse("2026-12-27T03:00:00.000Z");
  const now = () => clock;
  const catalog = fakeCatalog();
  let account = { token: "tok-one", userId: "user-1", email: "one@example.com", installId: "inst-1", clientVersion: "9.9.9-proof" };
  const admitCalls = [];
  const beats = [];
  const ends = [];
  const started = [];
  const finishes = [];
  const chats = [];
  let chatImpl = null;
  const fb = {
    refreshTelemetry: async () => null,
    hasFreebuffVault: () => true,
    loadAccount: async () => account,
    getCatalog: async () => catalog,
    catalogCached: () => catalog,
    admitSession: async (acct, args) => { admitCalls.push({ userId: acct.userId, instanceId: args.instanceId, handle: args.handle }); return { httpStatus: 200, json: { status: "active", instanceId: args.instanceId, admittedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + 3_600_000).toISOString() }, text: "" }; },
    endSession: async (acct, instanceId) => { ends.push({ userId: acct.userId, instanceId }); return { status: 200, text: "{}" }; },
    sessionHeartbeat: async (acct, instanceId) => { beats.push({ userId: acct.userId, instanceId }); return { status: 200, json: { status: "active" } }; },
    startAgentRun: async (acct) => { const runId = `run-${started.length + 1}`; started.push({ userId: acct.userId, runId }); return { httpStatus: 200, runId, text: "{}" }; },
    finishAgentRun: async (acct, runId, opts) => { finishes.push({ userId: acct.userId, runId, status: opts.status }); return { httpStatus: 200, text: "{}" }; },
    openChatStream: async (acct, { body }) => { const parsed = JSON.parse(body); chats.push({ userId: acct.userId, body: parsed }); return chatImpl(parsed); },
  };
  const server = transport.startFreebuffTransport(0, { fb, now, heartbeatMs: 20, log: () => {} });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body) => {
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const messages = [{ role: "system", content: "Engine system." }, { role: "user", content: "Same opening." }];
  try {
    chatImpl = async () => fakeUpstream(200, TOOL_SSE);
    const first = await post(engineBody({ model: "m-a", messages }));
    assert.equal(first.status, 200);
    assert.equal(admitCalls.length, 1);
    const oldInstance = admitCalls[0].instanceId;
    const meta1 = chats[0].body.codebuff_metadata;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.ok(beats.some((b) => b.userId === "user-1" && b.instanceId === oldInstance));

    account = { ...account, token: "tok-two", userId: "user-2", email: "two@example.com" };
    const beatMark = beats.length;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(beats.slice(beatMark).some((b) => b.userId === "user-2" && b.instanceId === oldInstance), false, "new token never heartbeats the old account's session");
    assert.equal(ends.some((e) => e.userId === "user-2" && e.instanceId === oldInstance), false, "new token never deletes the old account's session");

    chatImpl = async () => fakeUpstream(200, TEXT_SSE("second"));
    const second = await post(engineBody({ model: "m-a", messages }));
    assert.equal(second.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(admitCalls.length, 2, "the new account admits its own session");
    assert.equal(admitCalls[1].userId, "user-2");
    assert.notEqual(admitCalls[1].instanceId, oldInstance);
    const meta2 = chats.at(-1).body.codebuff_metadata;
    assert.equal(meta2.run_id, "run-2", "a new run id is started for the new account");
    assert.notEqual(meta2.trace_session_id, meta1.trace_session_id);
    assert.notEqual(meta2.client_id, meta1.client_id);
    assert.equal(finishes.every((f) => f.userId === "user-2" && f.runId === "run-2"), true, "the old account's open run is not finished with the new token");
    assert.equal(finishes.some((f) => f.runId === "run-1"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

if (!process.exitCode) console.log(`all ${passed} checks passed`);
