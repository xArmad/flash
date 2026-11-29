// Direct test: hit the live slot's Claude transport (port 8771) with an
// explicit body shape and inspect the describeCacheMarkers result via the
// wire log, correlated with messages.length.
import http from "node:http";

// Build a request with EXPLICIT messages.length that we control.
// Use port 8766 (OpenAI-compat) so pi-slot's handleChat processes it; §49
// runs inside apiRequestBody which handleChat chains to.
const messages = [];
for (let i = 0; i < 15; i += 1) {
  messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` });
}
// Must end on assistant → user pair for Pi's processing
messages.push({ role: "user", content: "What is 1+1?" });

const bodyJson = {
  model: "claude-opus-4-7",
  messages,
  stream: false,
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
    "x-session-id": `_s49_test_${Date.now()}`,
  },
}, (res) => {
  console.log(`status: ${res.statusCode}`);
  res.on("data", () => {});
  res.on("end", () => {
    console.log(`sent ${messages.length} messages (expected N-1 = ${messages.length - 1}, N-3 = ${messages.length - 3})`);
    console.log(`check latest claude-wire.log row for markerMsgIdxs`);
    process.exit(0);
  });
});
req.on("error", (e) => { console.log(`err: ${e.message}`); process.exit(1); });
setTimeout(() => { console.log("timeout"); req.destroy(); process.exit(1); }, 60_000);
req.end(body);
