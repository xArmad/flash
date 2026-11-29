// Live proof: a real Cursor Bidi/RunSSE turn through an isolated cursor-byok
// build to OpenCode Go, with no Pi slot in the path.
//
// This checks the two things the four-tool probe could not:
//   1. cursor-byok forwards the stable Cursor conversation id as
//      x-opencode-session, and reuses it on the second turn of the chat.
//   2. The provider request has the native Cursor tool catalog (Shell, Read,
//      StrReplace, ...), not the four-tool test surface.
//
// Claude rows are checked against claude-wire.log after every turn: only API
// 200 passes; a website fallback fails; a fallback/explicit 429 is reported
// as the distinct QUOTA-429 outcome (exit 2), never as a native success.
// Spends real Go/Claude quota. @proof-kind live

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAppend, encodeAppendClient, encodeKvAck, encodeRunSse, decodeFrames, fields, parseKvServer, varint } from "./_harness/proto.mjs";
import { classifyWireRows } from "./claude-wire-outcome.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const wireLog = process.env.FLASH_WIRE_LOG || path.join(here, "claude-wire.log");
const exe = path.join(repo, "cursor-byok", "target", "debug", "cursor-server.exe");
const liveDb = path.join(process.env.USERPROFILE || "C:\\Users\\armad", ".cursor-byok-v3", "cursor-byok.db");
const authFile = process.env.FLASH_OAUTH_AUTH || path.join(process.env.USERPROFILE || "", ".pi", "agent", "auth.json");
const modelType = process.env.PROOF_MODEL_TYPE || "openai";
const isAnthropic = modelType === "anthropic";
const modelId = process.env.PROOF_MODEL_ID || "deepseek-v4.1-flash";
const goBase = "https://opencode.ai/inference/go/openai/v1";
const modelBase = process.env.PROOF_MODEL_BASE || goBase;
const modelKey = process.env.PROOF_MODEL_KEY || (isAnthropic ? "claude-local-slot" : "");
const sessionHeader = isAnthropic ? "x-session-affinity" : "x-opencode-session";
const expectedRequestUrl = isAnthropic
  ? `${modelBase.replace(/\/+$/, "")}/v1/messages`
  : `${modelBase.replace(/\/+$/, "")}/chat/completions`;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const root = mkdtempSync(path.join(os.tmpdir(), "cursor-go-direct-"));
// A failure must not leave the copied database (it contains the model API key),
// so the default cleanup is unconditional. KEEP_PROOF is for a deliberate
// investigation, never for normal runs.
const keepProof = process.env.KEEP_PROOF === "1";
const reusedDb = process.env.PROOF_DB ? path.resolve(process.env.PROOF_DB) : "";
const livePort = Number(process.env.PROOF_LIVE_PORT || 0);
const dbCopy = livePort ? liveDb : reusedDb || path.join(root, "db-copy.sqlite");
const rawPasses = process.env.PROOF_RAW_PASSES === "1";
const compactTurns = Number(process.env.PROOF_COMPACT_TURNS || 6);
const summary = { stamp, root, checks: [], turns: [] };
summary.rawPasses = rawPasses;
summary.compactTurns = compactTurns;
summary.wireTurns = [];
let proxy = null;
let previousDetailedLogging = null;

function note(check, detail) {
  summary.checks.push({ check, detail, at: new Date().toISOString() });
  console.log(`${check}: ${detail}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function apiKey() {
  const auth = readJson(authFile);
  const key = auth?.["opencode-go"]?.key;
  if (!key) throw new Error(`no opencode-go API key in ${authFile}`);
  return key;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.status < 500) return response;
      last = `status ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} did not answer: ${last}`);
}

function copyDb() {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(liveDb, { readOnly: true });
  db.exec(`VACUUM INTO '${dbCopy.replace(/'/g, "''")}'`);
  db.close();
  const copy = new DatabaseSync(dbCopy);
  // The proof needs the request headers and body, which the recorder stores
  // only in detailed mode. This flag changes only the copied database.
  copy.prepare("UPDATE service_settings SET value_json = 'true', updated_at_ms = ? WHERE setting_key = 'llm_detailed_logging'")
    .run(Date.now());
  const integrity = copy.prepare("PRAGMA integrity_check").get();
  const calls = copy.prepare("SELECT COUNT(*) AS n FROM llm_calls").get();
  copy.close();
  note("db-copy", `integrity=${JSON.stringify(integrity)} llm_calls=${calls.n} bytes=${statSync(dbCopy).size}`);
}

function startProxy(port) {
  const env = {
    ...process.env,
    CURSOR_DATABASE_URL: `sqlite://${dbCopy}`,
    CURSOR_LISTEN_ADDR: `127.0.0.1:${port}`,
    USERPROFILE: path.join(root, "home"),
    APPDATA: path.join(root, "home", "AppData", "Roaming"),
    LOCALAPPDATA: path.join(root, "home", "AppData", "Local"),
    RUST_LOG: "cursor_server=info",
    ...(rawPasses ? { CURSOR_BYOK_DISABLE_QUALITY_PASSES: "1" } : {}),
  };
  mkdirSync(env.USERPROFILE, { recursive: true });
  mkdirSync(env.APPDATA, { recursive: true });
  mkdirSync(env.LOCALAPPDATA, { recursive: true });
  proxy = spawn(exe, [], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = path.join(root, "proxy.log");
  writeFileSync(log, "");
  const append = (chunk) => {
    try { writeFileSync(log, chunk, { flag: "a" }); } catch { /* best effort */ }
  };
  proxy.stdout.on("data", append);
  proxy.stderr.on("data", append);
  proxy.on("exit", (code) => note("proxy-exit", `code=${code}`));
  summary.proxyLog = log;
  summary.proxyPid = proxy.pid;
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill("SIGTERM"); } catch { resolve(); }
  });
}

async function deleteModel(port, hash) {
  const response = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/models/${encodeURIComponent(hash)}`, {
    method: "DELETE",
  });
  const text = await response.text();
  assert(response.ok, `model delete failed ${response.status}: ${text}`);
  note("model-delete", `hash=${hash}`);
}

async function createModel(port, key, { displayName = `Go direct ${stamp}`, contextWindow = 1000000 } = {}) {
  const body = {
    sort_order: 100,
    display_name: displayName,
    group_name: "Harness",
    type: modelType,
    base_url: modelBase,
    use_full_url: false,
    api_key: key,
    tooltip_data: "cursor-byok direct Go proof",
    model_id: modelId,
    openai_endpoint: isAnthropic ? "" : "/v1/chat/completions",
    openai_extra_params_enabled: false,
    openai_extra_params: {},
    custom_headers_enabled: isAnthropic,
    custom_headers: isAnthropic ? { "x-session-affinity": "{{SessionId}}" } : {},
    anthropic_extra_params_enabled: false,
    anthropic_extra_params: {},
    context_window_tokens: contextWindow,
    max_completion_tokens: 8192,
    anthropic_max_tokens: isAnthropic ? 8192 : null,
    anthropic_thinking_effort: isAnthropic ? "high" : null,
    thinking_budget_tokens: null,
  };
  const response = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/models`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: [body] }),
  });
  const text = await response.text();
  assert(response.ok, `model create failed ${response.status}: ${text}`);
  const created = JSON.parse(text);
  const model = Array.isArray(created) ? created[0] : created;
  assert(model?.model_hash, `model response has no hash: ${text}`);
  note("model-row", `hash=${model.model_hash} base=${model.base_url} custom_headers=${model.custom_headers_enabled}`);
  return model;
}

async function existingModel(port, hash) {
  const rows = await (await fetch(`http://127.0.0.1:${port}/__byok-api__/api/models`)).json();
  const model = rows.find((row) => row.model_hash === hash && !row.hidden);
  assert(model, `no visible model ${hash} on port ${port}`);
  note("model-existing", `hash=${model.model_hash} model=${model.model_id} base=${model.base_url}`);
  return model;
}

const seqnos = new Map();
function nextSeq(requestId) {
  const next = (seqnos.get(requestId) ?? -1) + 1;
  seqnos.set(requestId, next);
  return next;
}

async function appendClient(port, requestId, client) {
  const body = encodeAppendClient({ requestId, client, seqno: nextSeq(requestId) });
  const response = await fetch(`http://127.0.0.1:${port}/aiserver.v1.BidiService/BidiAppend`, {
    method: "POST",
    headers: { "content-type": "application/proto" },
    body,
  });
  const text = await response.text();
  assert(response.ok, `client append failed ${response.status}: ${text}`);
}

async function append(port, requestId, conversationId, modelHash, text, state = null) {
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const body = encodeAppend({
    requestId,
    conversationId,
    modelId: modelHash,
    text,
    messageId: `msg-${requestId}`,
    workspace,
    state,
  });
  const response = await fetch(`http://127.0.0.1:${port}/aiserver.v1.BidiService/BidiAppend`, {
    method: "POST",
    headers: { "content-type": "application/proto" },
    body,
  });
  const textResponse = await response.text();
  assert(response.ok, `append failed ${response.status}: ${textResponse}`);
  seqnos.set(requestId, 0);
  note("bidi-append", `request=${requestId} conversation=${conversationId}`);
}

function uintField(map, field) {
  const value = map.get(field)?.[0];
  return value ? Number(value.toString()) : 0;
}

function bytesField(map, field) {
  return map.get(field)?.[0] || Buffer.alloc(0);
}

/** Read AgentServerMessage.exec_server_message without a protobuf runtime. */
function parseExecServer(payload) {
  const top = fields(payload);
  const raw = top.get(2)?.[0];
  if (!raw) return null;
  const exec = fields(raw);
  // Foreground shell commands use ExecServerMessage.shell_stream_args (14);
  // shell_args (2) is the non-stream card shape. Both carry the same fields.
  const shell = exec.get(14)?.[0] || exec.get(2)?.[0];
  if (!shell) return { id: uintField(exec, 1), execId: bytesField(exec, 15).toString("utf8"), kind: "other" };
  const args = fields(shell);
  return {
    id: uintField(exec, 1),
    execId: bytesField(exec, 15).toString("utf8"),
    kind: "shell",
    command: bytesField(args, 1).toString("utf8"),
    cwd: bytesField(args, 2).toString("utf8"),
    toolCallId: bytesField(args, 4).toString("utf8"),
  };
}

function encodeShellStream({ id, execId, event, data = "", code = 0, cwd = "", ms = 0 }) {
  const tag = (field, wire) => varint((field << 3) | wire);
  const len = (field, bytes) => Buffer.concat([tag(field, 2), varint(bytes.length), bytes]);
  const str = (field, value) => len(field, Buffer.from(String(value), "utf8"));
  const int = (field, value) => Buffer.concat([tag(field, 0), varint(value)]);
  const shellStream = event === "exit"
    ? len(3, Buffer.concat([int(1, code), str(2, cwd), int(6, ms)]))
    : event === "stderr"
      ? len(2, str(1, data))
      : len(1, str(1, data));
  // ExecClientMessage.shell_stream is field 14; AgentClientMessage.
  // exec_client_message is field 2.
  const exec = Buffer.concat([int(1, id), len(14, shellStream), str(15, execId)]);
  return len(2, exec);
}

async function runSse(port, requestId, { timeoutMs = 180000, onExec = null } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/agent.v1.AgentService/RunSSE`, {
    method: "POST",
    headers: { "content-type": "application/proto" },
    body: encodeRunSse(requestId),
    signal: AbortSignal.timeout(timeoutMs + 5000),
  });
  if (!response.ok) throw new Error(`RunSSE status ${response.status}: ${await response.text()}`);
  const reader = response.body.getReader();
  let buffer = Buffer.alloc(0);
  let text = "";
  let frames = 0;
  let ended = false;
  const toolCalls = [];
  const checkpoints = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !ended) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer = Buffer.concat([buffer, Buffer.from(value)]);
    const decoded = decodeFrames(buffer);
    buffer = decoded.rest;
    for (const frame of decoded.frames) {
      frames += 1;
      text += frame.payload.toString("utf8");
      const checkpoint = fields(frame.payload).get(3)?.[0];
      if (checkpoint) checkpoints.push(Buffer.from(checkpoint));
      const kv = parseKvServer(frame.payload);
      if (kv?.kind === "set") await appendClient(port, requestId, encodeKvAck({ id: kv.id, kind: "set" }));
      else if (kv?.kind === "get") await appendClient(port, requestId, encodeKvAck({ id: kv.id, kind: "get" }));
      if (onExec) {
        const exec = parseExecServer(frame.payload);
        if (exec) {
          toolCalls.push(exec);
          const replies = await onExec(exec);
          for (const reply of Array.isArray(replies) ? replies : replies ? [replies] : []) {
            await appendClient(port, requestId, reply);
          }
        }
      }
      if ((frame.flags & 2) !== 0) ended = true;
    }
  }
  try { await reader.cancel(); } catch {}
  note("run-sse", `request=${requestId} frames=${frames} ended=${ended} chars=${text.length} tools=${toolCalls.length}`);
  return { text, frames, ended, toolCalls, checkpoints };
}

function rowsFor(requestId) {
  const db = new DatabaseSync(dbCopy, { readOnly: true });
  const run = db.prepare("SELECT run_id, conversation_id, status, failure_category, failure_summary FROM runs WHERE cursor_request_id = ? ORDER BY created_at_ms DESC LIMIT 1").get(requestId);
  const calls = run
    ? db.prepare("SELECT call_id, provider_call_index, status, request_url, model_id, tool_count, http_status, stream_event_count, error_message, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, duration_ms, ttft_ms FROM llm_calls WHERE run_id = ? ORDER BY provider_call_index, call_id").all(run.run_id)
    : [];
  const requests = calls.map((call) => {
    const request = db.prepare("SELECT headers_json, body_json FROM llm_call_requests WHERE call_id = ?").get(call.call_id);
    return {
      call,
      headers: request?.headers_json ? JSON.parse(request.headers_json) : null,
      body: request?.body_json ? JSON.parse(request.body_json) : null,
    };
  });
  db.close();
  return { run, calls, requests };
}

function readWireRows() {
  if (!existsSync(wireLog)) throw new Error(`Claude wire log is missing: ${wireLog}`);
  const rows = [];
  for (const line of readFileSync(wireLog, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* a torn final line is not a result */ }
  }
  return rows;
}

class WireOutcomeError extends Error {
  constructor(outcome) {
    super(`live Claude proof for ${modelId} ended as ${outcome.kind}: ` +
      `api=${outcome.apiRows.map((row) => row.status).join(",") || "none"} ` +
      `fallback=${outcome.fallbackRows.length} transports=${outcome.transports.join(",") || "none"}`);
    this.outcome = outcome;
  }
}

function totalsOf(list = summary.turns) {
  const calls = list.flatMap((turn) => turn.calls || []);
  const sum = (field) => calls.reduce((total, call) => total + (Number(call[field]) || 0), 0);
  return {
    turns: list.length,
    providerCalls: calls.length,
    inputTokens: sum("input_tokens"),
    outputTokens: sum("output_tokens"),
    cacheReadTokens: sum("cache_read_tokens"),
    cacheWriteTokens: sum("cache_write_tokens"),
    toolCalls: calls.reduce((total, call) => total + (Number(call.tool_count) > 0 ? 1 : 0), 0),
  };
}

async function turn(port, conversationId, modelHash, index, marker, options = {}) {
  const requestId = `go-direct-${stamp}-${index}`;
  // Wire rows are timestamped in this process; this boundary excludes the
  // previous turn (and any earlier fallback) from the current turn's result.
  const wireSince = new Date().toISOString();
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const text = options.text || (options.tool
    ? `Use the Shell tool to run exactly this PowerShell command: node -e "console.log('${options.toolMarker}')". Do not use Read, Write, or any other tool. After the command returns, reply exactly ${marker}.`
    : `Do not call any tools. Reply with exactly ${marker}.`);
  const toolResults = [];
  const onExec = options.tool
    ? async (exec) => {
        // Cursor sends non-tool execs (for example request_context) on the
        // same stream. Only answer the Shell call this turn asked for.
        if (exec.kind !== "shell") return null;
        const started = Date.now();
        const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", exec.command], {
          cwd: workspace,
          encoding: "utf8",
          timeout: 60_000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
        const cwd = exec.cwd || workspace;
        const stdout = result.stdout || "";
        const stderr = result.stderr || "";
        const replies = [];
        if (stdout) replies.push(encodeShellStream({ id: exec.id, execId: exec.execId, event: "stdout", data: stdout }));
        if (stderr) replies.push(encodeShellStream({ id: exec.id, execId: exec.execId, event: "stderr", data: stderr }));
        replies.push(encodeShellStream({
          id: exec.id,
          execId: exec.execId,
          event: "exit",
          code: result.status ?? 1,
          cwd,
          ms: Date.now() - started,
        }));
        toolResults.push({
          command: exec.command,
          status: result.status,
          stdout: (result.stdout || "").trim(),
          stderr: (result.stderr || "").trim(),
        });
        return replies;
      }
    : null;
  await append(port, requestId, conversationId, modelHash, text, options.state || null);
  const sse = await runSse(port, requestId, { onExec });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const rows = rowsFor(requestId);
  // Classify before the run-status assert: a 429 can fail the run without ever
  // reaching a completed fallback, and that still has to be reported as the
  // distinct quota exception rather than a generic provider failure.
  let wire = null;
  if (isAnthropic && livePort) {
    wire = classifyWireRows(readWireRows(), { model: modelId, since: wireSince });
    summary.wireTurns.push(wire);
    note("wire", `turn=${index} outcome=${wire.kind} api=${wire.apiRows.map((row) => row.status).join(",") || "none"} fallbacks=${wire.fallbackRows.length}`);
    if (wire.kind !== "api-200") throw new WireOutcomeError(wire);
  }
  assert(rows.run, `no run row for ${requestId}`);
  assert(rows.run.status === "completed", `run ${requestId} status ${rows.run.status}: ${rows.run.failure_summary}`);
  if (!options.skipMarker) {
    assert(sse.text.includes(marker), `marker ${marker} missing from SSE: ${sse.text.slice(0, 500)}`);
  }
  assert(rows.calls.length >= 1, `no provider call for ${requestId}`);
  if (options.tool) {
    assert(sse.toolCalls.some((exec) => exec.kind === "shell"), `no Shell call: ${JSON.stringify(sse.toolCalls)}; text=${sse.text.slice(-1200)}`);
    assert(toolResults.length >= 1, "Shell call was not executed");
    assert(sse.text.includes(options.toolMarker), `tool output marker missing: ${sse.text.slice(0, 500)}`);
  }
  for (const entry of rows.requests) {
    assert(entry.call.request_url === expectedRequestUrl, `request_url ${entry.call.request_url}, expected ${expectedRequestUrl}`);
    assert(entry.headers, `no recorded headers for ${entry.call.call_id}`);
    const session = entry.headers[sessionHeader] || entry.headers[sessionHeader.toLowerCase()];
    if (isAnthropic) {
      assert(session === conversationId, `x-session-affinity=${session}, expected ${conversationId}`);
    } else {
      assert(session === conversationId, `x-opencode-session=${session}, expected ${conversationId}`);
    }
    assert(entry.body, `no recorded body for ${entry.call.call_id}`);
    // Anthropic aliases such as claude-haiku-4-5 resolve to a dated wire id
    // (claude-haiku-4-5-20251001); the family/alias must match, not the date.
    const wireModel = String(entry.body.model || "");
    assert(wireModel === modelId || wireModel.startsWith(`${modelId}-`), `wire model=${wireModel}, expected ${modelId}`);
    const names = (entry.body.tools || []).map((tool) => isAnthropic ? tool?.name : tool?.function?.name).filter(Boolean);
    if (entry.call.tool_count > 0) {
      for (const native of ["Shell", "Read", "Write", "StrReplace", "Grep", "Glob", "Delete"]) {
        assert(names.includes(native), `native tool ${native} missing; saw ${names.join(",")}`);
      }
      assert(entry.call.tool_count >= 20, `provider saw only ${entry.call.tool_count} tools`);
    } else {
      assert((entry.body.tools || []).length === 0, "compaction call must not advertise tools");
    }
  }
  const result = {
    requestId,
    conversationId,
    marker,
    run: rows.run,
    calls: rows.calls,
    requests: rows.requests,
    wire,
    sseChars: sse.text.length,
    frames: sse.frames,
    ended: sse.ended,
    toolCalls: sse.toolCalls,
    toolResults,
    checkpoints: sse.checkpoints,
  };
  summary.turns.push(result);
  note("turn", `${requestId} run=${rows.run.run_id} calls=${rows.calls.length} tools=${rows.calls.map((call) => call.tool_count).join(",")} session=stable`);
  return result;
}

function readText(file) {
  return readFileSync(file, "utf8");
}

function finalCheckpoint(turn) {
  const state = turn.checkpoints[turn.checkpoints.length - 1];
  assert(state, `no ConversationStateStructure for ${turn.requestId}`);
  return state;
}

function runNode(file, cwd) {
  return spawnSync("node", [file], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}

function createMultiFileFixture() {
  const dir = path.join(root, "multi-fixture");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "a.js"), "function add(a, b) { return a - b; }\nmodule.exports = { add };\n");
  writeFileSync(path.join(dir, "b.js"), "function double(value) { return value + value + 1; }\nmodule.exports = { double };\n");
  const test = "const assert = require(\"assert\");\n"
    + "const { add } = require(\"./a\");\n"
    + "const { double } = require(\"./b\");\n"
    + "assert.strictEqual(add(2, 3), 5);\n"
    + "assert.strictEqual(double(4), 8);\n"
    + "console.log(\"MULTI-FIXTURE-OK\");\n";
  writeFileSync(path.join(dir, "test.js"), test);
  return { dir, test };
}

async function lifecycleMulti(port, model) {
  const { dir, test } = createMultiFileFixture();
  const marker = `MULTI-DONE-${stamp}`;
  const result = await turn(port, `cursor-go-multi-${stamp}`, model.model_hash, "multi", marker, {
    tool: true,
    toolMarker: "MULTI-FIXTURE-OK",
    text: `The directory ${dir} contains a.js, b.js, and test.js. a.js add and b.js double are wrong; fix both source files and leave test.js unchanged. Use only the Shell tool for all inspection and edits; do not use Read, Write, StrReplace, Grep, or Glob. Run "node test.js" in that directory with Shell. After it prints MULTI-FIXTURE-OK, reply exactly ${marker}.`,
  });
  assert(readText(path.join(dir, "test.js")) === test, "multi-file test was modified");
  const check = runNode("test.js", dir);
  assert(check.status === 0, `multi-file test failed: ${check.stdout}\n${check.stderr}`);
  assert(check.stdout.includes("MULTI-FIXTURE-OK"), `multi-file marker missing: ${check.stdout}`);
  note("lifecycle-multi", `turn=${result.requestId} files=a.js,b.js test=green`);
}

async function lifecycleRevert(port, model) {
  const dir = path.join(root, "revert-workspace");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "state.txt");
  const one = `REVERT-ONE-${stamp}`;
  const two = `REVERT-TWO-${stamp}`;
  const conversation = `cursor-go-revert-${stamp}`;
  writeFileSync(file, "initial");

  const first = await turn(port, conversation, model.model_hash, "revert-1", one, {
    tool: true,
    toolMarker: one,
    text: `Use the Shell tool to run exactly this PowerShell command: Set-Content -NoNewline -Path '${file.replace(/'/g, "''")}' -Value '${one}'; Get-Content -Raw '${file.replace(/'/g, "''")}'. Do not use Read, Write, or any other tool. After the command returns, reply exactly ${one}.`,
  });
  assert(readText(file) === one, `first revert file=${readText(file)}`);
  const beforeSecond = finalCheckpoint(first);

  const second = await turn(port, conversation, model.model_hash, "revert-2", two, {
    tool: true,
    toolMarker: two,
    text: `Use the Shell tool to run exactly this PowerShell command: Set-Content -NoNewline -Path '${file.replace(/'/g, "''")}' -Value '${two}'; Get-Content -Raw '${file.replace(/'/g, "''")}'. Do not use Read, Write, or any other tool. After the command returns, reply exactly ${two}.`,
  });
  assert(readText(file) === two, `second revert file=${readText(file)}`);
  assert(second.checkpoints.length > 0, "second turn published no checkpoint");

  // Cursor restores its file snapshot locally and resumes from the earlier
  // ConversationStateStructure. Do both halves of that operation here.
  writeFileSync(file, one);
  const third = await turn(port, conversation, model.model_hash, "revert-3", one, {
    state: beforeSecond,
    tool: true,
    toolMarker: one,
    text: `Use the Shell tool to run exactly this PowerShell command: Get-Content -Raw '${file.replace(/'/g, "''")}'. Do not use Read, Write, or any other tool. Then reply exactly ${one}.`,
  });
  const replayed = JSON.stringify(third.requests.map((entry) => entry.body));
  assert(replayed.includes(one), "revert did not retain the earlier turn");
  assert(!replayed.includes(two), "revert replayed the discarded turn");
  assert(third.toolResults[0].stdout.includes(one), `revert file read=${third.toolResults[0].stdout}`);
  note("lifecycle-revert", `turn=${third.requestId} checkpoint=${beforeSecond.length}B discarded-turn=absent file=${one}`);
}

async function lifecycleCompaction(port, key) {
  const model = await createModel(port, key, {
    displayName: `Go compaction ${stamp}`,
    contextWindow: 24_000,
  });
  const conversation = `cursor-go-compact-${stamp}`;
  const turns = [];
  let compactedAt = 0;
  for (let index = 1; index <= compactTurns; index += 1) {
    const marker = `COMPACT-${index}-${stamp}`;
    const result = await turn(port, conversation, model.model_hash, `compact-${index}`, marker, {
      tool: true,
      toolMarker: "xxxxxxxxxxxxxxxx",
      text: `Use the Shell tool to run exactly this PowerShell command: node -e "console.log('x'.repeat(40000))" . Do not use Read, Write, or any other tool. After the command returns, reply exactly ${marker}.`,
    });
    turns.push(result);
    const summaryCalls = result.requests.filter((entry) => entry.call.tool_count === 0);
    if (summaryCalls.length > 0) {
      const summaryBodies = result.requests.map((entry) => JSON.stringify(entry.body)).join("\n");
      assert(summaryBodies.includes("<conversation_summary>"), "summary call completed without a summary in the next request");
      compactedAt = index;
      note("lifecycle-compaction", `turn=${result.requestId} summary-calls=${summaryCalls.length} history=rebuilt`);
    }
  }
  assert(compactedAt > 0, `${compactTurns} long turns did not force compaction`);
  note("lifecycle-long", `turns=${turns.length} compacted-at=${compactedAt} post-compaction=${turns.length - compactedAt}`);
  return turns;
}

/**
 * The `/byok` arm of the quality layer: a real 58K Shell result through the
 * native forwarder. The normal arm runs context/dedupe then the 16K-tail
 * shaper; PROOF_RAW_PASSES disables both. This is not the Bidi prompt pass.
 */
async function directLongResult(port, model, key) {
  const proofKey = `proof-${stamp}`;
  const settings = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/settings/external-api`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, api_key: proofKey }),
  });
  assert(settings.ok, `external API enable failed ${settings.status}: ${await settings.text()}`);
  const listed = await (await fetch(`http://127.0.0.1:${port}/byok/v1/models`, {
    headers: { authorization: `Bearer ${proofKey}` },
  })).json();
  const publicId = listed?.data?.[0]?.id;
  assert(publicId, `no public model id: ${JSON.stringify(listed)}`);
  const code = `DIRECT-LONG-${stamp}`;
  const rows = [];
  for (let index = 0; index < 300; index += 1) {
    rows.push(`row ${index} ${String(index).padStart(4, "0")} ${"y".repeat(170)}`);
  }
  const raw = `STREAM-START\n${rows.join("\n")}\nfinal result code: ${code}\n`;
  const started = Date.now();
  const response = await fetch(`http://127.0.0.1:${port}/byok/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${proofKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: publicId,
      messages: [
        { role: "system", content: "You inspect shell output and return the requested result code." },
        { role: "user", content: "Inspect the shell result that follows." },
        { role: "assistant", content: null, tool_calls: [{ id: "shell-long", type: "function", function: { name: "Shell", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "shell-long", name: "Shell", content: raw },
        { role: "user", content: "Reply with exactly the final result code and nothing else." },
      ],
      tools: [{ type: "function", function: { name: "Shell", description: "Run a shell command.", parameters: { type: "object", properties: { command: { type: "string" } } } } }],
      max_tokens: 8_192,
      reasoning_effort: "high",
      thinking: { type: "enabled" },
      stream: false,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  if (!response.ok) throw new Error(`direct long HTTP ${response.status}: ${text.slice(0, 500)}`);
  const json = JSON.parse(text);
  const reply = String(json.choices?.[0]?.message?.content || "");
  const usage = json.usage || {};
  const result = {
    rawPasses,
    chars: raw.length,
    promptTokens: Number(usage.prompt_tokens) || 0,
    completionTokens: Number(usage.completion_tokens) || 0,
    seconds,
    pass: reply.trim() === code,
    reply: reply.trim().slice(0, 100),
  };
  summary.directLong = result;
  note("direct-long", `raw=${rawPasses} chars=${result.chars} prompt=${result.promptTokens} completion=${result.completionTokens} seconds=${result.seconds} pass=${result.pass}`);
  assert(result.pass, `direct long answer=${JSON.stringify(result.reply)}`);
  return result;
}

function setDetailedLogging(value, file = liveDb) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  const previous = db.prepare("SELECT value_json FROM service_settings WHERE setting_key = 'llm_detailed_logging'").get()?.value_json ?? null;
  db.prepare("INSERT INTO service_settings (setting_key, value_json, updated_at_ms) VALUES ('llm_detailed_logging', ?, ?) ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms")
    .run(value, Date.now());
  db.close();
  return previous;
}

async function main() {
  if (livePort) {
    assert(existsSync(liveDb), `missing ${liveDb}`);
    if (!isAnthropic) assert(existsSync(authFile), `missing ${authFile}`);
    const key = isAnthropic ? modelKey : apiKey();
    summary.port = livePort;
    summary.live = true;
    await waitFor(`http://127.0.0.1:${livePort}/__byok-api__/healthz`, 15000, "live cursor-byok");
    note("live-start", `port=${livePort} db=live`);
    const previousLogging = setDetailedLogging("true");
    let model = null;
    const existingHash = process.env.PROOF_MODEL_HASH || "";
    try {
      model = existingHash
        ? await existingModel(livePort, existingHash)
        : await createModel(livePort, key, { displayName: `Go live proof ${stamp}` });
      const conversationId = `cursor-go-live-${stamp}`;
      const toolMarker = `CURSOR-LIVE-TOOL-${stamp}`;
      // One live shape for every row: an ordinary three-turn conversation,
      // ending in a real workspace task. Exact-output-only prompts in the
      // history made Opus 5 skip the Shell call on turn 3; natural wording
      // keeps the interaction a coding task instead of an extraction request.
      await turn(livePort, conversationId, model.model_hash, 1, "", {
        text: `Hi! We are about to do a small workspace check. Reply with one short friendly sentence.`,
        skipMarker: true,
      });
      await turn(livePort, conversationId, model.model_hash, 2, "", {
        text: `Thanks. What is one good practice for keeping a coding workspace tidy? Reply in one sentence.`,
        skipMarker: true,
      });
      await turn(livePort, conversationId, model.model_hash, 3, "", {
        tool: true,
        toolMarker,
        skipMarker: true,
        text: `Now use the Shell tool, not Write or Read, to create a file named proof.txt in the current workspace containing the text ${toolMarker}, then read it back with the same Shell command and tell me what it contains.`,
      });
      summary.ok = true;
      summary.outcome = "api-200";
    } finally {
      if (model && !existingHash) await deleteModel(livePort, model.model_hash).catch((error) => note("model-delete-error", String(error)));
      // Do not let a transient settings write hide the turn failure (the live
      // process can still hold the SQLite lock while it finishes a request).
      try { setDetailedLogging(previousLogging ?? "false"); }
      catch (error) { note("logging-restore-error", String(error)); }
      writeFileSync(path.join(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    }
    console.log(`proof ok: ${path.join(root, "summary.json")}`);
    return;
  }
  assert(existsSync(exe), `missing ${exe}; run cargo build -p cursor-server`);
  assert(existsSync(liveDb), `missing ${liveDb}`);
  if (!isAnthropic) assert(existsSync(authFile), `missing ${authFile}`);
  const key = isAnthropic ? modelKey : apiKey();
  const port = await freePort();
  summary.port = port;
  note("start", `root=${root} port=${port} exe=${path.basename(exe)} db=${reusedDb ? "reused" : "copy"} raw-passes=${rawPasses}`);
  if (reusedDb) note("db-reuse", dbCopy);
  else copyDb();
  startProxy(port);
  await waitFor(`http://127.0.0.1:${port}/__byok-api__/healthz`, 30000, "isolated cursor-byok");
  note("proxy-ready", `pid=${proxy.pid}`);
  // A reused fresh database has no detailed-logging row. The proof reads the
  // recorded request headers and body, so seed the same setting the live path
  // sets, and restore it when the proof is done.
  previousDetailedLogging = setDetailedLogging("true", dbCopy);
  summary.previousLogging = previousDetailedLogging;
  const model = await createModel(port, key);
  if (process.env.PROOF_COMPACT_ONLY === "1") {
    await lifecycleCompaction(port, key);
    if (process.env.PROOF_DIRECT_LONG === "1") await directLongResult(port, model, key);
    summary.ok = true;
    summary.totals = totalsOf();
    writeFileSync(path.join(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`proof ok: ${path.join(root, "summary.json")}`);
    return;
  }
  const conversationId = `cursor-go-conversation-${stamp}`;
  const marker1 = `CURSOR-GO-ONE-${stamp}`;
  const marker2 = `CURSOR-GO-TWO-${stamp}`;
  const first = await turn(port, conversationId, model.model_hash, 1, marker1);
  const second = await turn(port, conversationId, model.model_hash, 2, marker2);
  const toolMarker = `CURSOR-TOOL-OK-${stamp}`;
  const third = await turn(port, conversationId, model.model_hash, 3, `CURSOR-GO-TOOL-DONE-${stamp}`, { tool: true, toolMarker });
  assert(first.calls[0].provider_call_index === 0, "first call index changed");
  assert(second.calls[0].provider_call_index === 0, "second call index changed");
  assert(third.toolResults[0].stdout.includes(toolMarker), `tool stdout ${third.toolResults[0].stdout}`);
  if (process.env.PROOF_LIFECYCLE === "1") {
    await lifecycleMulti(port, model);
    await lifecycleRevert(port, model);
    await lifecycleCompaction(port, key);
  }
  summary.ok = true;
  summary.totals = totalsOf();
  writeFileSync(path.join(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`proof ok: ${path.join(root, "summary.json")}`);
}

main()
  .catch((error) => {
    summary.ok = false;
    if (error instanceof WireOutcomeError) {
      summary.error = error.message;
      summary.outcome = error.outcome.kind;
      summary.wire = error.outcome;
      if (error.outcome.kind === "quota-429") {
        console.error(`QUOTA-429: ${error.message}; website fallback is not a native success`);
        process.exitCode = 2;
      } else {
        console.error(`${error.outcome.kind.toUpperCase()}: ${error.message}`);
        process.exitCode = 1;
      }
    } else {
      summary.error = error instanceof Error ? error.stack : String(error);
      process.exitCode = 1;
    }
    try { writeFileSync(path.join(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`); } catch {}
    console.error(error);
  })
  .finally(async () => {
    await stopChild(proxy);
    if (previousDetailedLogging !== null) setDetailedLogging(previousDetailedLogging, dbCopy);
    if (keepProof) console.error(`artifacts kept: ${root}`);
    else rmSync(root, { recursive: true, force: true });
  });
