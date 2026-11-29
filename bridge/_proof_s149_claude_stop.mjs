/**
 * @proof-kind offline
 * @proof-timeout 120000
 * §149 2026-11-14 — Stop closes the Claude upstream request; it does not read
 * it to the end.
 *
 * Owner: "even if it's claude, close that shit, what's the point of reverse
 * engineering claude code if you're not able to close it?" The transport used
 * to keep reading api.anthropic.com after the local reply closed ("The local
 * reply is gone. Keep reading the website so the finished answer can still be
 * the point the next message continues from"). §148 made a subagent Stop cancel
 * the child run, which closes this local reply; the upstream kept generating.
 * A pause never reaches this handler: byok keeps the provider call, and the
 * slot only aborts a turn it has decided is a Stop.
 *
 *   S1 the local request is destroyed mid-stream -> the upstream body is
 *      cancelled and the remaining chunks never arrive
 *   S2 a turn that is left alone still reaches message_stop with every chunk
 *
 * No network: fetch is stubbed for api.anthropic.com; any other URL is a 503.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s149-claude-stop-"));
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

let mode = "long";
const upstream = { sent: 0, planned: 0, canceled: false };
const enc = new TextEncoder();
const sse = (type, data) => enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const opening = (c) => {
  c.enqueue(sse("message_start", { message: { id: "m1", uuid: "u1", type: "message", role: "assistant", content: [], model: "claude-opus-5-5", stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }));
  c.enqueue(sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
};
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (!target.startsWith("https://api.anthropic.com/v1/messages")) {
    return new Response("offline proof", { status: 503 });
  }
  const planned = mode === "long" ? 40 : 5;
  const stopAfter = mode === "long" ? null : planned;
  upstream.planned = planned;
  upstream.sent = 0;
  upstream.canceled = false;
  let timer = null;
  const stream = new ReadableStream({
    start(c) {
      opening(c);
      let sent = 0;
      timer = setInterval(() => {
        if (sent >= planned) {
          clearInterval(timer);
          if (stopAfter != null) {
            c.enqueue(sse("content_block_stop", { index: 0 }));
            c.enqueue(sse("message_stop", {}));
          }
          return;
        }
        sent += 1;
        upstream.sent = sent;
        c.enqueue(sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "x" } }));
      }, 25);
      timer.unref?.();
    },
    cancel() {
      if (timer) clearInterval(timer);
      upstream.canceled = true;
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
};

const desktop = await import("./claude-desktop.mjs");
const server = desktop.startClaudeTransport(0, { background: false });
await new Promise((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
const port = server.address().port;

const body = { model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads until `stop` says so, then destroys the local request (a Stop). */
function postAndStop(stop) {
  return new Promise((resolve) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-session-affinity": "proof-session" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (stop(text) && !request.destroyed) {
          request.destroy();
          resolve({ text });
        }
      });
      res.on("end", () => resolve({ text, ended: true }));
      res.on("error", () => resolve({ text, ended: true }));
    });
    request.on("error", () => resolve({ text: "", ended: true }));
    request.setTimeout(15_000, () => request.destroy(new Error("proof request hung 15 s")));
    request.end(JSON.stringify(body));
  });
}

/** Reads a whole reply, like a turn nobody stopped. */
function postWhole() {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-session-affinity": "proof-session" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    request.on("error", reject);
    request.setTimeout(15_000, () => request.destroy(new Error("proof request hung 15 s")));
    request.end(JSON.stringify(body));
  });
}

let code = 1;
try {
  // S1: Stop mid-stream. The old transport kept reading; the stub would then
  // deliver all 40 chunks (1 s of 25 ms ticks) with the client gone.
  mode = "long";
  const first = await postAndStop((text) => /content_block_delta/.test(text));
  await sleep(1600);
  check(
    "S1 a stopped turn cancels the upstream body",
    upstream.canceled === true,
    `canceled=${upstream.canceled}`,
  );
  check(
    "S1 the remaining chunks never arrive after Stop",
    upstream.sent < upstream.planned,
    `sent=${upstream.sent}/${upstream.planned}`,
  );
  check(
    "S1 the stopped reply never claimed the answer was finished",
    !/message_stop/.test(first.text || ""),
    `reply=${JSON.stringify(String(first.text || "").slice(0, 60))}`,
  );

  // S2: an unstopped turn still completes, with every chunk and message_stop.
  mode = "short";
  const second = await postWhole();
  check(
    "S2 an unstopped turn reaches message_stop with every chunk",
    second.status === 200 && /message_stop/.test(second.text) && upstream.sent === upstream.planned,
    `status=${second.status} sent=${upstream.sent}/${upstream.planned}`,
  );

  code = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
} finally {
  server.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§149 claude stop: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(code);
