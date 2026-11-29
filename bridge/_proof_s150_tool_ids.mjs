/**
 * @proof-kind offline
 * @proof-timeout 120000
 * §150 2026-11-14 — an empty tool_use id must not cost a whole Claude session.
 *
 * Forensic: chat 349d3d07 (14:52Z–19:13Z) sent 118 turns to :8771. Every turn
 * carried `messages.3.content.1.tool_use.id = ""` and its tool_result "",
 * which Anthropic refuses with `messages.3.content.1.tool_use.id: String
 * should match pattern '^[a-zA-Z0-9_-]+$'`. Each 400 fell back to the
 * claude.ai website path, which has no prompt cache and re-sent the whole
 * 230–247 KB prompt; the session meter hit 100 % while the week sat at 18 %.
 *
 *   T1 an empty tool_use id is minted a valid one, the matching tool_result
 *      gets the same id, and a valid id is left alone
 *   T2 two sends of the same history mint the same ids (the cache prefix must
 *      not move between turns)
 *   T3 a 400 that says the message body is malformed does NOT fall back to
 *      the website (that fallback is the multiplier)
 *   T4 an empty tool_use name (valid id) is renamed to one stable placeholder;
 *      the resumed 939K-char chat 2026-11-14 23:44Z failed on exactly that
 *
 * No network: fetch is stubbed; any non-Messages URL is counted as a website
 * hit and answered 503.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s150-tool-ids-"));
const accounts = path.join(root, "accounts");
fs.mkdirSync(path.join(accounts, "fake01"), { recursive: true });
const fakeAuth = path.join(root, "auth.json");
fs.writeFileSync(fakeAuth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 } }));
// Sandbox BEFORE claude-desktop loads (it reads these at import time).
process.env.FLASH_OAUTH_AUTH = fakeAuth;
process.env.FLASH_WIRE_LOG = path.join(root, "wire.log");
process.env.FLASH_CLAUDE_STATE = path.join(root, "state.json");
process.env.FLASH_CLAUDE_ACCOUNTS = accounts;
process.env.FLASH_GO_ROOT = path.join(root, "go");
process.env.FLASH_GO_AUTH = path.join(root, "go-auth.json");

const { protectText } = await import("./claude-secret.mjs");
fs.writeFileSync(path.join(accounts, "fake01", "session.bin"), protectText(JSON.stringify({ cookie: "sessionKey=offline-proof; lastActiveOrg=org-proof", orgId: "org-proof" })));
fs.writeFileSync(path.join(accounts, "fake01", "meta.json"), JSON.stringify({ id: "fake01", label: "Proof", rank: 1 }));
fs.writeFileSync(path.join(accounts, "active.json"), JSON.stringify({ id: "fake01" }));

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

let mode = "accept";
let lastBody = null;
let messagesCalls = 0;
let websiteHits = 0;
const ID = /^[a-zA-Z0-9_-]+$/;
const enc = new TextEncoder();
const sse = (type, data) => enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const bodyIds = (body) => {
  const out = [];
  for (const message of body?.messages || []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === "tool_use") out.push(["use", block.id]);
      if (block?.type === "tool_result") out.push(["result", block.tool_use_id]);
    }
  }
  return out;
};

globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (!target.startsWith("https://api.anthropic.com/v1/messages")) {
    websiteHits += 1;
    return new Response("offline proof: no website", { status: 503 });
  }
  messagesCalls += 1;
  const body = JSON.parse(String(init.body || "{}"));
  lastBody = body;
  if (mode === "refuse") {
    const detail = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages.5.content.0.text: field required" } });
    return new Response(detail, { status: 400, headers: { "content-type": "application/json" } });
  }
  const bad = bodyIds(body).find(([, id]) => typeof id !== "string" || !ID.test(id));
  if (bad) {
    const detail = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `messages.3.content.1.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'` } });
    return new Response(detail, { status: 400, headers: { "content-type": "application/json" } });
  }
  const badName = (body?.messages || []).some((m) => Array.isArray(m?.content)
    && m.content.some((b) => b?.type === "tool_use" && (typeof b.name !== "string" || !b.name.trim())));
  if (badName) {
    const detail = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages.3.content.1.tool_use.name: String should have at least 1 character" } });
    return new Response(detail, { status: 400, headers: { "content-type": "application/json" } });
  }
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(sse("message_start", { message: { id: "m1", type: "message", role: "assistant", content: [], model: "claude-opus-5-5", stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }));
      c.enqueue(sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
      c.enqueue(sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }));
      c.enqueue(sse("content_block_stop", { index: 0 }));
      c.enqueue(sse("message_stop", {}));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
};

const desktop = await import("./claude-desktop.mjs");
const server = desktop.startClaudeTransport(0, { background: false });
await new Promise((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
const port = server.address().port;

// The shape byok sent on every turn of chat 349d3d07: an assistant tool call
// with no id, its result, and a valid pair that must not be touched.
const body = {
  model: "claude-opus-5-5",
  max_tokens: 100,
  stream: true,
  messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "tool_use", id: "", name: "Read", input: { path: "a.png" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "", content: "ok" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_valid_1", name: "Read", input: { path: "b.png" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_valid_1", content: "ok" }] },
    // §155: valid id, empty name (the resumed chat's exact failure).
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_noname", name: "", input: { path: "c.png" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_noname", content: "ok" }] },
    { role: "user", content: "continue" },
  ],
};

function post(payload) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-session-affinity": "proof-session" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    request.on("error", reject);
    request.setTimeout(15_000, () => request.destroy(new Error("proof request hung 15 s")));
    request.end(JSON.stringify(payload));
  });
}

let code = 1;
try {
  // T1: the repaired request is accepted and stays paired.
  mode = "accept";
  const first = await post(body);
  const ids = bodyIds(lastBody);
  const uses = ids.filter(([kind]) => kind === "use").map(([, id]) => id);
  const pairs = ids.filter(([kind]) => kind === "result").map(([, id]) => id);
  check(
    "T1 the empty tool id is repaired and the request is accepted",
    first.status === 200 && ids.length === 6 && ids.every(([, id]) => ID.test(id)),
    `status=${first.status} ids=${JSON.stringify(uses)}`,
  );
  check(
    "T1 the tool_result carries the same minted id",
    uses[0] === pairs[0] && uses[0] !== "",
    `use=${uses[0]} result=${pairs[0]}`,
  );
  check(
    "T1 a valid id is left untouched",
    uses[1] === "toolu_valid_1" && pairs[1] === "toolu_valid_1",
    `use=${uses[1]}`,
  );

  // T4: the empty name is renamed, and only that one is touched.
  const useBlocks = (lastBody?.messages || []).flatMap((m) => Array.isArray(m?.content) ? m.content : [])
    .filter((b) => b?.type === "tool_use");
  check(
    "T4 an empty tool name is renamed to one stable placeholder",
    useBlocks.length === 3 && useBlocks.every((b) => typeof b.name === "string" && b.name.trim())
    && useBlocks.filter((b) => b.name === "unknown_tool").length === 1
    && useBlocks.find((b) => b.id === "toolu_valid_1")?.name === "Read",
    JSON.stringify(useBlocks.map((b) => [b.id, b.name])),
  );

  // T2: the same history mints the same ids on the next send (cache prefix).
  const again = await post(body);
  const againIds = bodyIds(lastBody).map(([, id]) => id);
  check(
    "T2 the same history mints the same ids on a second send",
    again.status === 200 && JSON.stringify(againIds) === JSON.stringify(ids.map(([, id]) => id)),
    `first=${JSON.stringify(ids.map(([, id]) => id))} second=${JSON.stringify(againIds)}`,
  );

  // T3: a malformed-body 400 is surfaced, not re-sent to the website.
  mode = "refuse";
  websiteHits = 0;
  messagesCalls = 0;
  const refused = await post(body);
  check(
    "T3 a malformed-body 400 does not fall back to the website",
    websiteHits === 0 && messagesCalls === 1,
    `website=${websiteHits} messages=${messagesCalls}`,
  );
  check(
    "T3 the refusal is reported to the client",
    /event: error/.test(refused.text || "") || /invalid_request_error/.test(refused.text || ""),
    `reply=${JSON.stringify(String(refused.text || "").slice(0, 80))}`,
  );

  code = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
} finally {
  server.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§150 tool ids: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(code);
