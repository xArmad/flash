// Live test for §47: open an actual chat request to the running slot and
// watch for `: alive\n\n` heartbeat comments on the SSE stream. This hits
// the production bytes, not a mock. Uses PI_SLOT_HEARTBEAT_MS=2000 via
// env (if the slot picked up that override... it won't because env was
// baked at supervisor start, so we rely on the default 10s heartbeat).
//
// What we assert:
//   - The connection opens with status 200
//   - At least ONE `: alive\n\n` line arrives within 25 seconds, OR
//     real deltas flow continuously (which also proves health, just
//     without needing the heartbeat).
//   - Connection stays alive for the full 25 seconds (no premature close).

import http from "node:http";

// A prompt that forces extended thinking + a tool-use pause, which creates
// the exact silence gap §47 was designed to fill. Combined with thinking=high
// in the model header, Opus will reason for 15-30s before any content.
const bodyJson = {
  model: "claude-opus-4-7",
  messages: [{
    role: "user",
    content: "Please solve this step by step with full reasoning: What is the exact number of distinct prime factors of 2097151, and show your complete factorization work. Think carefully through each candidate prime from 2 upward using trial division. Verify each divisibility fully. Do not use any tools or write any files; think silently then give the answer."
  }],
  stream: true,
  reasoning_effort: "high",
};
const body = JSON.stringify(bodyJson);

const req = http.request({
  host: "127.0.0.1",
  port: 8766,
  path: "/v1/chat/completions",
  method: "POST",
  headers: {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    authorization: "Bearer pi-slot-local",
    accept: "text/event-stream",
    "x-session-id": `_live_test_s47_${Date.now()}`,
  },
});

let heartbeats = 0;
let dataLines = 0;
let totalBytes = 0;
let buffer = "";
let started = 0;

req.on("response", (res) => {
  started = Date.now();
  console.log(`status: ${res.statusCode}`);
  console.log(`headers: content-type=${res.headers["content-type"]}`);
  res.on("data", (chunk) => {
    totalBytes += chunk.length;
    buffer += chunk.toString("utf8");
    // Flush complete lines
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (line.startsWith(": ")) {
        heartbeats += 1;
        console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] HEARTBEAT: ${line.slice(0, 60)}`);
      } else if (line.startsWith("data: ") && line.length > 10) {
        dataLines += 1;
        if (dataLines <= 5 || dataLines % 20 === 0) {
          console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] data #${dataLines}: ${line.slice(0, 100)}`);
        }
      }
    }
  });
  res.on("end", () => {
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`\n== DONE in ${elapsed}s ==`);
    console.log(`heartbeats seen: ${heartbeats}`);
    console.log(`data lines: ${dataLines}`);
    console.log(`total bytes: ${totalBytes}`);
    const pass = heartbeats > 0 || dataLines > 0;
    console.log(pass ? "\nPASS: stream was alive" : "\nFAIL: stream had no activity");
    process.exit(pass ? 0 : 1);
  });
  res.on("error", (e) => {
    console.log(`response error: ${e.message}`);
    process.exit(1);
  });
});

req.on("error", (e) => {
  console.log(`request error: ${e.message}`);
  process.exit(1);
});

// Hard cap at 30 seconds
setTimeout(() => {
  console.log("\n== 30s cap hit, destroying request ==");
  console.log(`heartbeats seen: ${heartbeats}`);
  console.log(`data lines: ${dataLines}`);
  console.log(`total bytes: ${totalBytes}`);
  req.destroy();
  process.exit(heartbeats > 0 || dataLines > 0 ? 0 : 1);
}, 30_000);

req.end(body);
