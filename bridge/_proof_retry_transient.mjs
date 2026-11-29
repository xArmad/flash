/**
 * @proof-kind offline  (fetch is mocked; the URL below is only matched, never called)
 * §29 proof — Transient-error retry policy for the Messages API.
 *
 * Shape proof over `claude-desktop.mjs`: the retry loop exists, retries
 * exactly 2 extra times, covers 529/503/500/502 only (not 429/4xx), honors
 * `retry-after`, caps the delay, and logs each retry to the wire log.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");

let pass = 0;
let fail = 0;
function check(label, cond) {
  cond ? pass++ : fail++;
  process.stdout.write(`${cond ? "pass" : "FAIL"}  ${label}\n`);
}

check(
  "RETRYABLE_STATUSES is exactly {500, 502, 503, 529}",
  /const RETRYABLE_STATUSES = new Set\(\[500,\s*502,\s*503,\s*529\]\);/.test(src),
);
check("MAX_API_RETRIES is 2", /const MAX_API_RETRIES = 2;/.test(src));
check("retry base is 500ms", /const RETRY_BASE_MS = 500;/.test(src));
check("retry cap is 5s", /const RETRY_CAP_MS = 5000;/.test(src));
check(
  "retryDelayMs honors retry-after header",
  /retry-after/.test(src) && /Math\.min\(header \* 1000, RETRY_CAP_MS\)/.test(src),
);
check(
  "retryDelayMs applies exponential + jitter",
  /RETRY_BASE_MS \* Math\.pow\(3, attempt\)/.test(src) && /jitter = Math\.floor\(Math\.random\(\) \* 250\)/.test(src),
);
// §74: the loop's SHAPE changed in §63 (one extra pass for the thinking-binding
// fallback, `let serializedBody`), and two regexes here went stale. The
// behaviour is what matters, so it is now driven with a mocked fetch below
// (section B) instead of matched as text.
check(
  "each retry is logged to the wire log with transport=api-retry (§32 added requestId arg)",
  /noteWire\(\{ model, effort, status: response\.status, transport: "api-retry"/.test(src),
);
check(
  "every retry writes a stderr line (so flash-slot.log captures it)",
  /claude-desktop api-retry attempt=/.test(src),
);
check(
  "429 is NOT in the retry set (account rotation path is used instead)",
  !/\[500,\s*502,\s*503,\s*529,\s*429/.test(src)
    && !/RETRYABLE_STATUSES\.has\(429\)/.test(src),
);
// ===== B: behaviour with a mocked fetch (offline; needs FLASH_OAUTH_AUTH or a
// valid local token, and FLASH_WIRE_LOG so no row lands in the live log) =====
if (!process.env.FLASH_OAUTH_AUTH || !process.env.FLASH_WIRE_LOG) {
  process.stdout.write("note  B skipped: run through _run_proofs.mjs (it supplies a fake token and a temp wire log)\n");
} else {
  const { openApiCompletion } = await import("./claude-desktop.mjs");
  const sse = () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { id: "t", type: "message", role: "assistant", content: [], model: "t", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`));
    c.close();
  } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  async function drive(statuses) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes("api.anthropic.com/v1/messages")) throw new Error(`unexpected ${url}`);
      calls.push(init.body);
      const status = statuses[Math.min(calls.length - 1, statuses.length - 1)];
      // "throw": the socket never answered (undici TypeError "fetch failed",
      // ECONNRESET, DNS). "abort": fetchHeaders' own header timeout fired.
      if (status === "throw") throw new TypeError("fetch failed");
      if (status === "abort") throw new Error("no response headers within 90 s");
      return status === 200 ? sse() : new Response(`{"error":{"message":"s${status}"}}`, { status, headers: { "retry-after": "0" } });
    };
    let ok = false;
    try { await openApiCompletion({ model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, "retry-proof"); ok = true; } catch { ok = false; }
    return { calls, ok };
  }
  const allBusy = await drive([529]);
  check("B1 529 every time: 1 try + MAX_API_RETRIES (2) retries, then it gives up", allBusy.calls.length === 3 && !allBusy.ok);
  const thenOk = await drive([529, 200]);
  check("B2 529 then 200: one retry, success", thenOk.calls.length === 2 && thenOk.ok);
  const limit = await drive([429]);
  check("B3 429 is not retried here (account rotation handles it)", limit.calls.length === 1 && !limit.ok);
  const bad = await drive([400]);
  check("B4 a plain 400 is not retried", bad.calls.length === 1 && !bad.ok);
  check("B5 every retry sends byte-identical body (serialized once)", allBusy.calls.every((b) => b === allBusy.calls[0]));
  // §75: a network throw (no HTTP status at all) is the most transient failure
  // there is. Before §75 it skipped the loop entirely: ONE "fetch failed" sent
  // the whole turn to the claude.ai website path (36 times in flash-slot.log).
  const blip = await drive(["throw", 200]);
  check("B6 'fetch failed' then 200: retried on the API, not handed to the website", blip.calls.length === 2 && blip.ok);
  const dead = await drive(["throw"]);
  check("B7 network dead: 1 try + 2 retries, then it gives up (caller may fall back)", dead.calls.length === 3 && !dead.ok);
  const slow = await drive(["abort", 200]);
  check("B8 header timeout then 200: retried once", slow.calls.length === 2 && slow.ok);
  check("B9 network retries re-send the identical body", dead.calls.every((b) => b === dead.calls[0]));
}

process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
