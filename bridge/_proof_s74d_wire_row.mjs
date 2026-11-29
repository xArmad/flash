/**
 * @proof-kind offline
 * §74d — claude-wire.log rows, checked by READING THE ROWS (behaviour), not
 * by matching noteWire's source. noteWire takes named fields now; the old
 * proofs pinned its ten positional arguments (s32, s41, s46, s61, s64,
 * retry_transient), so this proof carries what they meant.
 *
 *   W1 a served API request: transport api, requestId, systemChars,
 *      toolsChars, markerCount/markerMsgIdxs (§32/§41/§46)
 *   W2 a retried 529: an api-retry row with the request id, then the 200
 *   W3 a refused 400: an api row with status 400 and the request id
 *   W4 a keepalive ping row and a message_stop usage row keep their fields
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s74d-wire-"));
const wire = path.join(root, "wire.log");
const fakeAuth = path.join(root, "auth.json");
fs.writeFileSync(fakeAuth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 } }));
process.env.FLASH_OAUTH_AUTH = fakeAuth;
process.env.FLASH_WIRE_LOG = wire;
process.env.FLASH_CLAUDE_STATE = path.join(root, "state.json");
process.env.FLASH_CLAUDE_ACCOUNTS = path.join(root, "accounts");
process.env.CLAUDE_KEEPALIVE_PINGS = "0";

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

let script = [];
globalThis.fetch = async (url) => {
  if (!String(url).startsWith("https://api.anthropic.com/v1/messages")) return new Response("offline", { status: 503 });
  const next = script.shift() || { status: 200 };
  const headers = { "content-type": "text/event-stream", "anthropic-request-id": next.id || "req_ok" };
  if (next.status !== 200) return new Response('{"error":{"type":"x"}}', { status: next.status, headers });
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")); c.close(); } }), { status: 200, headers });
};

const desktop = await import("./claude-desktop.mjs");
const rows = () => (fs.existsSync(wire) ? fs.readFileSync(wire, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const body = {
  model: "claude-opus-5-5",
  max_tokens: 100,
  system: [{ type: "text", text: "sys" }],
  tools: [{ name: "Read", description: "read", input_schema: { type: "object" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }, { role: "assistant", content: [{ type: "text", text: "yo" }] }, { role: "user", content: [{ type: "text", text: "again" }] }],
};

try {
  script = [{ status: 200, id: "req_served" }];
  await desktop.openApiCompletion(structuredClone(body), "s1");
  const served = rows().find((r) => r.requestId === "req_served");
  check("W1 served row: transport, requestId, system/tools sizes, marker census", served?.transport === "api" && served.status === 200
    && served.systemChars > 0 && served.toolsChars > 0 && typeof served.markerCount === "number" && Array.isArray(served.markerMsgIdxs), JSON.stringify(served));

  script = [{ status: 529, id: "req_overloaded" }, { status: 200, id: "req_after_retry" }];
  await desktop.openApiCompletion(structuredClone(body), "s2");
  const retry = rows().find((r) => r.requestId === "req_overloaded");
  check("W2 529 logged as api-retry with its request id, then served", retry?.transport === "api-retry" && retry.status === 529 && rows().some((r) => r.requestId === "req_after_retry" && r.status === 200));

  script = [{ status: 400, id: "req_refused" }];
  let refused = null;
  try { await desktop.openApiCompletion(structuredClone(body), "s3"); } catch (error) { refused = error; }
  const row400 = rows().find((r) => r.requestId === "req_refused");
  check("W3 refused 400: api row with status and request id, error thrown", /refused \(400\)/.test(String(refused?.message)) && row400?.transport === "api" && row400.status === 400);

  desktop.noteWire({ model: "m", effort: "high", status: 200, transport: "keepalive", usage: { cache_read_input_tokens: 5000 }, requestId: "req_ping" });
  desktop.noteWire({ model: "m", effort: "high", status: 200, transport: "api", usage: { input_tokens: 7, cache_creation_input_tokens: 11, output_tokens: 3, output_tokens_details: { thinking_tokens: 2 } }, requestId: "req_stop" });
  const ping = rows().find((r) => r.requestId === "req_ping");
  const stop = rows().find((r) => r.requestId === "req_stop");
  check("W4 keepalive + usage rows keep their fields", ping?.transport === "keepalive" && ping.cacheRead === 5000 && stop?.inputTokens === 7 && stop.cacheWrite === 11 && stop.outputTokens === 3 && stop.thinkingTokens === 2 && stop.effort === "high");

  // §153: one usage row now carries the whole bill: session, duration, the
  // real cache split and cost at Fable 5.2's actual rates (read 0.025x,
  // 1h write 2x). This is the row the token report reads.
  desktop.noteWire({
    model: "claude-fable-5-2", effort: "medium", status: 200, transport: "api", requestId: "req_cost",
    session: "sess-153", durationMs: 12,
    usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 80, ephemeral_1h_input_tokens: 120 }, output_tokens: 50, output_tokens_details: { thinking_tokens: 5 } },
  });
  const cost = rows().find((r) => r.requestId === "req_cost");
  const expectedUsd = (10 * 8 + 1000 * 0.2 + 80 * 10 + 120 * 16 + 50 * 40) / 1e6;
  check("W5 usage row: context/uncached/cache-hit, session, duration and cost at real Fable rates",
    cost?.contextTokens === 1210 && cost?.uncachedTokens === 260 && cost?.cacheHitPct === 82.6
    && cost?.session === "sess-153" && cost?.durationMs === 12 && Math.abs(cost?.costUsd - expectedUsd) < 1e-9, JSON.stringify(cost));

  // §154: a refusal keeps the API's sentence, whitespace collapsed and capped.
  desktop.noteWire({ model: "m", status: 400, transport: "api", requestId: "req_bad", error: "messages.0.content.0: Bad\n block " + "x".repeat(1500) });
  const bad = rows().find((r) => r.requestId === "req_bad");
  check("W6 refusal row carries the API error, single-line and capped",
    bad?.error?.startsWith("messages.0.content.0: Bad block") && bad.error.length === 1000 && !bad.error.includes("\n"), JSON.stringify(bad));
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
  results.push(false);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§74d wire rows: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.length && results.every(Boolean) ? 0 : 1);
