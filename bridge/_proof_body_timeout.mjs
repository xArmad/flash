/**
 * A request body that never finishes must be answered, not waited on.
 *
 * On 2026-10-27 the proxy posted a 311 KB order and got no response headers;
 * the slot stayed healthy (`/health` answered, no failed supervisor probe) and
 * the call burned the proxy's full 300 s idle timeout. `readRequestBody` had no
 * deadline, so a handler parked on an unfinished body matches that exactly.
 *
 * This drives the real helper through a real HTTP server:
 *   - a client that sends part of a declared body and stops -> 408 inside the
 *     bound, and the stall report names bytes/declared;
 *   - a normal POST -> still served;
 *   - a third POST after the stalled one -> still served.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { readRequestBody } from "./body-read.mjs";

const stalls = [];
const server = createServer(async (req, res) => {
  const read = await readRequestBody(req, undefined, {
    timeoutMs: 400,
    onStall: (report) => stalls.push(report),
  });
  if (!read.ok) {
    res.shouldKeepAlive = false;
    res.writeHead(read.status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: read.error }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, length: read.text.length }));
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

// 1. A declared body that stops halfway, answered inside the bound.
const started = Date.now();
const answer = await new Promise((resolve, reject) => {
  const socket = connect(port, "127.0.0.1", () => {
    socket.write(
      "POST /v1/chat/completions HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Type: application/json\r\n" +
        "Content-Length: 100000\r\n" +
        "X-Reversecursor-Session: body-proof\r\n" +
        "\r\n" +
        '{"messages":[',
    );
  });
  let text = "";
  const timer = setTimeout(() => {
    socket.destroy();
    reject(new Error("the stalled body was never answered"));
  }, 5000);
  socket.on("data", (chunk) => {
    text += chunk.toString("utf8");
  });
  socket.on("error", () => {
    // the server closes the connection after answering; the answer is what matters
  });
  socket.on("close", () => {
    clearTimeout(timer);
    resolve(text);
  });
});
const waited = Date.now() - started;
assert.match(answer, /HTTP\/1\.1 408/, `no 408 answer: ${JSON.stringify(answer.slice(0, 120))}`);
assert.ok(waited < 4000, `the answer took ${waited}ms`);
assert.equal(stalls.length, 1, `the stall report did not fire: ${JSON.stringify(stalls)}`);
assert.equal(stalls[0].declared, 100000);
assert.ok(stalls[0].bytes > 0 && stalls[0].bytes < 100000, `bytes=${stalls[0].bytes}`);
assert.equal(stalls[0].url, "/v1/chat/completions");

// 2. A normal body still works.
async function post(body) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  return { status: response.status, body: await response.json() };
}
const normalBody = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
const normal = await post(normalBody);
assert.equal(normal.status, 200);
assert.equal(normal.body.length, normalBody.length);

// 3. The server still serves after the stalled connection.
const again = await post("{}");
assert.equal(again.status, 200);

await new Promise((resolve) => server.close(resolve));
console.log(
  `body deadline ok: a stalled ${stalls[0].bytes}/${stalls[0].declared} byte body answered 408 in ${waited}ms; later posts still served`,
);
