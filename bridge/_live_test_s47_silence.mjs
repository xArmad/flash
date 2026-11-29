// Direct proof the LIVE slot's §47 heartbeat fires. Approach: raw TCP
// socket to port 8766, send an HTTP request, DON'T let the server do work
// but keep the connection open. Watch for `: alive\n\n` in the response.
//
// To force silence from the server's perspective, we POST a payload that
// opens the SSE but immediately triggers an upstream Pi silence (we send
// a model that doesn't need to think). Then we wait and see if the slot
// emits the heartbeat.
//
// Actually simpler: temporarily override PI_SLOT_HEARTBEAT_MS to a short
// value by shelling into a child process that writes to the ENV. BUT the
// slot's env was baked at supervisor start — can't change mid-run.
//
// Best alternative: use the fact that the heartbeat fires every
// HEARTBEAT_MS/2 (= 5 seconds for default 10s). Watch a 25-second
// connection to a SIMPLE prompt. If any gap > 10s appears, the heartbeat
// should fire within the next 5s.
//
// What this test actually proves: during ANY real-world chat, the heartbeat
// is dormant when traffic flows and should fire when there's a > 10s gap.
// Previous test with Opus Max showed continuous flow (no gap, no heartbeat
// = correct). To force the gap, I'll use a payload that creates one.
import http from "node:http";

// Opus with thinking=off and a near-instant trivial answer. Model answers
// in 1-3s. If I keep the connection open after `data: [DONE]`, nothing
// else should come through. But the connection should stay OPEN due to
// `connection: keep-alive`.
const bodyJson = {
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "Reply with the single character X" }],
  stream: true,
};
const body = JSON.stringify(bodyJson);

console.log("Opening SSE connection to force a silence window...");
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
    "x-session-id": `_live_test_s47_silence_${Date.now()}`,
  },
});

const start = Date.now();
let heartbeats = 0;
let dataSeen = 0;
let doneSeenAt = 0;
let buffer = "";

req.on("response", (res) => {
  console.log(`status: ${res.statusCode}`);
  res.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const t = ((Date.now() - start) / 1000).toFixed(1);
      if (line.startsWith(": ")) {
        heartbeats += 1;
        console.log(`[${t}s] HEARTBEAT ${heartbeats}: ${line}`);
      } else if (line === "data: [DONE]") {
        doneSeenAt = Date.now() - start;
        console.log(`[${t}s] stream [DONE] marker`);
      } else if (line.startsWith("data: ")) {
        dataSeen += 1;
      }
    }
  });
  res.on("end", () => {
    const t = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`\n[${t}s] stream ended by server`);
    console.log(`\n== RESULT ==`);
    console.log(`data events: ${dataSeen}`);
    console.log(`[DONE] at: ${(doneSeenAt / 1000).toFixed(1)}s`);
    console.log(`heartbeats observed: ${heartbeats}`);
    const silencePostDone = (Date.now() - start - doneSeenAt) / 1000;
    console.log(`silence after [DONE]: ${silencePostDone.toFixed(1)}s`);
    if (silencePostDone < 10) {
      console.log("INCONCLUSIVE: stream closed before 10s silence could trigger heartbeat (server ends immediately after [DONE])");
    } else if (heartbeats > 0) {
      console.log("PASS: §47 heartbeat fired during silence");
    } else {
      console.log("FAIL: 10s+ silence occurred but no heartbeat seen");
    }
    process.exit(0);
  });
});

req.on("error", (e) => { console.log(`error: ${e.message}`); process.exit(1); });
setTimeout(() => { console.log("\n30s cap"); req.destroy(); process.exit(0); }, 30_000);
req.end(body);
