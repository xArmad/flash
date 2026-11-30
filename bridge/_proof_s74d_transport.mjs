/**
 * @proof-kind offline
 * @proof-timeout 120000
 * §74d — the Claude transport never waits forever, and a login signed in
 * through Flash (session.bin only) is the account actually used. No network:
 * fetch is stubbed for api.anthropic.com and every other URL gets a 503. The
 * saved login is a DPAPI blob made on this machine (local PowerShell, no
 * network) in a sandbox accounts folder.
 *
 *   T1 an account with only session.bin is usable and becomes the active one
 *      (before: activeAccountId required a Cookies copy, so it fell back to
 *      "desktop" while the panel showed the new account selected)
 *   T3 Messages API stream stalls mid-answer -> an `error` event reaches the engine
 *      (it retries) after the idle window, instead of hanging
 *   T4 fetchHeaders: a server that accepts and never answers -> rejected
 *      after the header timeout
 *
 * T2 and T5 covered the claude.ai website transport and were removed with it
 * in §151. No copy of that transport is kept.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s74d-transport-"));
const accounts = path.join(root, "accounts");
fs.mkdirSync(path.join(accounts, "fake01"), { recursive: true });
const fakeAuth = path.join(root, "auth.json");
fs.writeFileSync(fakeAuth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 } }));
// Sandbox BEFORE claude-desktop loads (it reads these at import time).
process.env.FLASH_OAUTH_AUTH = fakeAuth;
process.env.FLASH_WIRE_LOG = path.join(root, "wire.log");
process.env.FLASH_CLAUDE_STATE = path.join(root, "state.json");
process.env.FLASH_CLAUDE_ACCOUNTS = accounts;
process.env.FLASH_CLAUDE_STREAM_IDLE_MS = "1500";
process.env.FLASH_GO_ROOT = path.join(root, "go");
process.env.FLASH_GO_AUTH = path.join(root, "go-auth.json");

const { protectText } = await import("./claude-secret.mjs");
fs.writeFileSync(path.join(accounts, "fake01", "session.bin"), protectText(JSON.stringify({ cookie: "sessionKey=offline-proof; lastActiveOrg=org-proof", orgId: "org-proof" })));
fs.writeFileSync(path.join(accounts, "fake01", "meta.json"), JSON.stringify({ id: "fake01", label: "Proof", rank: 1 }));
fs.writeFileSync(path.join(accounts, "active.json"), JSON.stringify({ id: "fake01" }));

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

const enc = new TextEncoder();
const sse = (type, data) => enc.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const opening = (c) => {
  c.enqueue(sse("message_start", { message: { id: "m1", uuid: "u1", type: "message", role: "assistant", content: [], model: "claude-opus-5-5", stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } }));
  c.enqueue(sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
  c.enqueue(sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hello" } }));
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const target = String(url);
  if (target.startsWith("https://api.anthropic.com/v1/messages")) {
    // T3: the answer starts, then the connection goes silent (never closes).
    return new Response(new ReadableStream({ start(c) { opening(c); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  return new Response("offline proof", { status: 503 });
};

const desktop = await import("./claude-desktop.mjs");
const server = desktop.startClaudeTransport(0, { background: false });
await new Promise((resolve) => (server.listening ? resolve() : server.once("listening", resolve)));
const port = server.address().port;

function post(body) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-session-affinity": "proof-session" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text, ms: Date.now() - started }));
    });
    req.on("error", (error) => resolve({ status: 0, text: String(error?.message || error), ms: Date.now() - started }));
    req.setTimeout(15_000, () => req.destroy(new Error("proof request hung 15 s")));
    req.end(JSON.stringify(body));
  });
}

const body = { model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] };
let code = 1;
try {
  check("T1 a session.bin-only account is usable and active", desktop.accountUsable?.("fake01") === true && desktop.activeAccountId() === "fake01", `active=${desktop.activeAccountId()}`);

  const t3 = await post(body);
  check("T3 API stall: error event to the engine after the idle window", t3.status === 200 && /event: error/.test(t3.text) && /before message_stop/.test(t3.text) && t3.ms < 8000, `${t3.ms} ms`);

  const sink = net.createServer(() => { /* accept, never answer */ });
  await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const t4Start = Date.now();
  let t4Error = "";
  // fetchHeaders calls the global fetch; give it the real one (loopback only) for this check.
  const stub = globalThis.fetch;
  globalThis.fetch = realFetch;
  try {
    if (typeof desktop.fetchHeaders !== "function") throw new Error("fetchHeaders missing");
    await desktop.fetchHeaders(`http://127.0.0.1:${sink.address().port}/`, {}, 800);
  } catch (error) {
    t4Error = String(error?.message || error);
  } finally {
    globalThis.fetch = stub;
    sink.close();
  }
  check("T4 fetchHeaders gives up on a silent server", /no response headers/.test(t4Error) && Date.now() - t4Start < 5000, `${Date.now() - t4Start} ms: ${t4Error.slice(0, 80)}`);

  code = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
} finally {
  server.close();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§74d transport: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(code);
