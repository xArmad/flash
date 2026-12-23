/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * Claude faults found in the December 2026 review, each driven through the real
 * transport against a fake Anthropic on a loopback port. Accounts, logins, logs
 * and caches live in a temp folder.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-faults-"));
const at = (name) => path.join(root, name);
const accounts = at("accounts");
fs.mkdirSync(accounts);

const seen = [];
const uploads = [];
const files = new Map();
const ctl = { plan: [], hangFiles: false };
const credential = (headers) => headers["x-api-key"] || headers.authorization;
const fake = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const json = (status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  if (req.url === "/v1/files") {
    const upload = { open: true };
    uploads.push(upload);
    res.on("close", () => { upload.open = false; });
    if (ctl.hangFiles) return;
    const id = `file_${uploads.length}`;
    files.set(id, credential(req.headers));
    json(200, { id });
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const row = { body, credential: credential(req.headers), status: 200 };
  seen.push(row);
  const foreign = [...JSON.stringify(body.messages || []).matchAll(/"file_id":"(file_\d+)"/g)]
    .map((match) => match[1])
    .find((id) => files.get(id) !== row.credential);
  const item = ctl.plan.shift() || (foreign ? { status: 404, message: `File not found: ${foreign}` } : {});
  if (item.status) {
    row.status = item.status;
    json(item.status, { type: "error", error: { type: item.type || "invalid_request_error", message: item.message } });
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event("message_start", { message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], usage: item.usage || { input_tokens: 12, output_tokens: 1 } } });
  event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "one " } });
  if (item.badLine) res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"text":"LOST\n\n');
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "three" } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
  event("message_stop", {});
  res.end();
});
await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));

fs.writeFileSync(at("auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-proof", expires: Date.now() + 864e5 } }));
fs.writeFileSync(at("models.json"), JSON.stringify({ models: [{ id: "claude-opus-7", contextWindow: 1_000_000, maxTokens: 128_000 }] }));
Object.assign(process.env, {
  FLASH_ANTHROPIC_BASE: `http://127.0.0.1:${fake.address().port}`,
  FLASH_CLAUDE_ACCOUNTS: accounts,
  FLASH_CLAUDE_ROUTING: at("routing.json"),
  FLASH_CLAUDE_MODELS_SNAPSHOT: at("models.json"),
  FLASH_CLAUDE_STATE: at("state.json"),
  FLASH_OAUTH_AUTH: at("auth.json"),
  FLASH_WIRE_LOG: at("wire.log"),
  FLASH_SIZE_CENSUS_LOG: at("census.log"),
  FLASH_EMPTY_ENDINGS_LOG: at("empty.log"),
  FLASH_IMAGE_OFFLOAD_CACHE: at("offload.json"),
  FLASH_GO_ROOT: at("go"),
  FLASH_GO_AUTH: at("go-auth.json"),
});
const claude = await import("./claude-desktop.mjs");
const saved = await import("./claude-accounts.mjs");
const { protectText } = await import("./claude-secret.mjs");
const { setRoutingMode } = await import("./go-accounts.mjs");
const { offloadImages } = await import("./image-offload.mjs");
const { limitResetAt } = await import("./routing.mjs");
const { elideStale } = await import("./stale-elide.mjs");
if (path.resolve(claude.accountPaths().dir) !== path.resolve(accounts)) throw new Error("the accounts folder is not the sandbox");

const transport = claude.startClaudeTransport(0, { background: false });
if (!transport.listening) await new Promise((resolve) => transport.once("listening", resolve));
const url = `http://127.0.0.1:${transport.address().port}/v1/messages`;

const TOOLS = ["Shell", "WebSearch", "WebFetch"].map((name) => ({ name, description: name, input_schema: { type: "object" } }));
const request = (model, messages) => ({ model, max_tokens: 128_000, stream: true, system: [{ type: "text", text: "sys" }], tools: TOOLS, messages });
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const said = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
const call = (id, content) => [
  { role: "assistant", content: [{ type: "tool_use", id: `t${id}`, name: "Shell", input: { command: "x" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: `t${id}`, content }] },
];
const output = (id, size) => `out${id} ${"abcdefgh ".repeat(size / 9)}`;
const shot = (seed, bytes) => [{ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.alloc(bytes, seed).toString("base64") } }];
const work = (label, turns, calls, size) => [
  ...Array.from({ length: turns }, (_, t) => [
    user(`${label} ask ${t}`),
    ...Array.from({ length: calls }, (_, c) => call(`${t}_${c}`, output(c, size))).flat(),
    said("ok"),
  ]).flat(),
  user("next"),
];
const cuts = (row) => (JSON.stringify(row.body.messages).match(/older tool output omitted/g) || []).length;
async function post(body, { session = "s", signal } = {}) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-session-affinity": session }, body: JSON.stringify(body), signal });
  return { status: response.status, text: await response.text() };
}
async function open(session, body, pinned = null) {
  const from = seen.length;
  const opened = await claude.openCompletion(body, session, pinned);
  await opened.response.body.cancel();
  return seen.slice(from);
}

let failed = 0;
async function check(name, run) {
  ctl.plan = [];
  ctl.hangFiles = false;
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${String(error.message).slice(0, 300)}`); }
}

await check("C1 a new model gets its published size, not a 200K guess", async () => {
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-7"]) {
    await post(request(model, work("size", 12, 12, 4000)), { session: model });
    assert.equal(seen.at(-1).body.max_tokens, 128_000, model);
    assert.equal(cuts(seen.at(-1)), 0, `${model} lost tool output`);
  }
});

const sealed = protectText(JSON.stringify({ cookie: "sessionKey=proof", orgId: "org" }));
const row = (id, meta = {}) => {
  fs.mkdirSync(path.join(accounts, id), { recursive: true });
  fs.writeFileSync(path.join(accounts, id, "session.bin"), sealed);
  fs.writeFileSync(path.join(accounts, id, "meta.json"), JSON.stringify({ id, label: id, rank: 1, enabled: true, ...meta }));
};
const metaOf = (id) => JSON.parse(fs.readFileSync(path.join(accounts, id, "meta.json"), "utf8"));

await check("C2 saved website logins share one Claude login, so a limit is asked once and marked once", async () => {
  row("subA");
  row("subB", { rank: 2 });
  setRoutingMode("claude", "order");
  saved.useAccount("subA");
  const from = seen.length;
  ctl.plan = [1, 2, 3].map(() => ({ status: 429, type: "rate_limit_error", message: "This request would exceed your account's rate limit." }));
  const reply = await post(request("claude-opus-5-5", [user("hi")]));
  assert.equal(reply.status, 429);
  assert.equal(seen.length - from, 1, "the same login was asked again");
  assert.equal(metaOf("subB").exhaustedUntil, undefined, "a row that was never used is marked full");
  assert.doesNotMatch(reply.text, /1 other saved/);
});

await check("C3 an expired website login does not make a working Claude login look signed out", async () => {
  for (const id of ["subA", "subB"]) fs.rmSync(path.join(accounts, id), { recursive: true });
  row("subC", { signedOut: true });
  const key = saved.saveClaudeApiAccount("key", `sk-ant-api03-${"k".repeat(40)}`);
  saved.useAccount("subC");
  const shown = (await saved.controlStatus()).accounts.find((account) => account.id === "subC");
  assert.equal(shown.signedOut, false, "the panel says signed out while Claude answers");
  saved.useAccount(key.id, { by: "limit-move" });
  assert.equal(saved.returnToPreferred(), "subC", "turns stay on the paid key");
});

await check("C4 one long task is trimmed like several short ones", () => {
  const messages = [user("do the long task"), ...Array.from({ length: 900 }, (_, i) => call(i, output(i, 3000))).flat()];
  const { boundary, saved: removed } = elideStale(messages);
  assert.ok(boundary > 0 && removed > 1_000_000, `boundary=${boundary} removed=${removed}`);
});

await check("C5 screenshots are not counted as text", async () => {
  const messages = [user("fix the page"), ...Array.from({ length: 4 }, (_, i) => call(`s${i}`, shot(i + 1, 600_000))).flat(), said("seen"), user("continue")];
  await post(request("claude-opus-5-5", messages), { session: "shots" });
  assert.equal(seen.at(-1).body.max_tokens, 128_000);
});

await check("C6 a call with no result is answered, or every later turn is refused", () => {
  const { messages } = claude.apiRequestBody(request("claude-opus-5-5", [
    user("q"),
    { role: "assistant", content: [{ type: "text", text: "a" }, { type: "tool_use", id: "", name: "", input: {} }, { type: "tool_use", id: "toolu_ok", name: "Shell", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_ok", content: "x" }] },
    user("again"),
  ]));
  const ids = (message, type, key) => message.content.filter((block) => block.type === type).map((block) => block[key]).sort();
  assert.deepEqual(ids(messages[2], "tool_result", "tool_use_id"), ids(messages[1], "tool_use", "id"));
});

await check("C7 a refused request keeps Anthropic's status", async () => {
  for (const status of [400, 413]) {
    ctl.plan = [{ status, message: "messages.3: refused" }];
    const reply = await post(request("claude-opus-5-5", [user("hi")]));
    assert.equal(reply.status, status);
    assert.match(reply.text, /invalid_request_error/);
  }
});

await check("C8 Stop ends screenshot uploads, and slow uploads do not hold the turn", async () => {
  ctl.hangFiles = true;
  const stop = new AbortController();
  const messages = [user("look"), ...Array.from({ length: 12 }, (_, i) => call(`u${i}`, shot(i + 40, 70_000))).flat(), said("ok"), user("continue")];
  const from = uploads.length;
  const turn = post(request("claude-opus-5-5", messages), { session: "stop", signal: stop.signal }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok(uploads.length > from, "nothing was uploading");
  stop.abort();
  await turn;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(uploads.slice(from).filter((upload) => upload.open).length, 0, "uploads still running after Stop");
  const slow = offloadImages({ messages }, { cache: new Map(), upload: () => new Promise(() => {}), budgetMs: 200 });
  const result = await Promise.race([slow, new Promise((resolve) => setTimeout(resolve, 1500, null))]);
  assert.ok(result, "the turn waited for a stuck upload");
  assert.equal(result.changed, false);
});

await check("C9 an uploaded screenshot belongs to the login that uploaded it", async () => {
  const chat = (seed) => request("claude-opus-5-5", [user(`look ${seed}`), ...[0, 1, 2].map((i) => call(i, shot(seed + i, 70_000))).flat(), said("ok"), user("continue")]);
  await open("chat1", chat(100));
  await open("chat2", chat(110));
  const moved = await open("chat1", chat(100), { kind: "api", id: "k", key: "sk-ant-api03-proof" });
  assert.deepEqual(moved.map((r) => r.status), [200], "the other login's file was sent first");
  const before = uploads.length;
  await open("chat2", chat(110));
  assert.equal(uploads.length, before, "a chat that never moved uploaded again");
});

await check("C10 one chat's refused history does not stop trimming in the others", async () => {
  await open("chatB", request("claude-opus-5-5", work("B", 30, 25, 3000)));
  const size = JSON.stringify(seen.at(-1).body.messages).length;
  ctl.plan = [{ status: 400, message: "messages.5.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation" }];
  await open("chatA", request("claude-opus-5-5", work("A", 30, 25, 3000)));
  await open("chatB", request("claude-opus-5-5", work("B", 30, 25, 3000)));
  assert.equal(JSON.stringify(seen.at(-1).body.messages).length, size);
});

await check("C11 an old tool result is sent the same way every turn, or the cache is lost", async () => {
  const skills = `<agent_skills>\n${"- a skill row\n".repeat(40)}</agent_skills>`;
  const first = [user(`${skills}\n1`), ...call(1, "\x1b[32mok\x1b[0m   \n".repeat(3) + "line   \n".repeat(60)), said("ok"), user("plain")];
  const sent = () => seen.at(-1).body.messages[2].content[0].content;
  await open("cache", request("claude-opus-5-5", first));
  const before = sent();
  await open("cache", request("claude-opus-5-5", [...first, said("ok"), user(`${skills}\n2`)]));
  assert.equal(sent(), before);
});

await check("C12 a short wait is not turned into a five-hour one", () => {
  const now = Date.now();
  const headers = new Headers({
    "retry-after": "5",
    "anthropic-ratelimit-unified-5h-utilization": "0.20",
    "anthropic-ratelimit-unified-5h-reset": String(Math.floor(now / 1000) + 4 * 3600),
  });
  assert.equal(Date.parse(limitResetAt("rate_limit_error", headers, "", now)) - now, 5000);
});

await check("C13 an unreadable part of the reply is an error, not missing text", async () => {
  ctl.plan = [{ badLine: true }];
  const { text } = await post(request("claude-opus-5-5", [user("hi")]));
  assert.match(text, /event: error/);
  assert.doesNotMatch(text, /message_stop\n/);
});

await check("C14 a fully cached prompt is not counted twice", async () => {
  ctl.plan = [{ usage: { input_tokens: 0, cache_read_input_tokens: 50_000, output_tokens: 1 } }];
  const { text } = await post(request("claude-opus-5-5", [user("x".repeat(175_000))]));
  assert.equal(JSON.parse(/data: (\{"type":"message_start".*)/.exec(text)[1]).message.usage.input_tokens, 0);
});

for (const server of [transport, fake]) {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
