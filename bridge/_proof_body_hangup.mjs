/**
 * Prove a client that hangs up mid-body cannot kill the server.
 *
 * Run: node _proof_body_hangup.mjs
 *
 * The old handlers did `for await (const chunk of req)` with no catch. A Stop
 * press, a chat switch, or a reload during a large upload rejected that read;
 * `the old slot (removed)` turns an unhandled rejection into `process.exit(1)`. This
 * server uses the same `readRequestBody`, sends a partial body, destroys the
 * socket, and then requires the server to answer a normal request.
 */
import http from "node:http";
import net from "node:net";
import assert from "node:assert/strict";
import { readRequestBody } from "./body-read.mjs";

const server = http.createServer(async (req, res) => {
  const read = await readRequestBody(req);
  if (!read.ok) {
    res.writeHead(read.status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: read.error }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, bytes: read.text.length }));
});

await new Promise((resolve) => server.listen(8898, "127.0.0.1", resolve));
const port = 8898;

// 1. Announce 500 bytes, send 11, then destroy the socket.
await new Promise((resolve) => {
  const socket = net.connect({ host: "127.0.0.1", port }, () => {
    socket.write(
      "POST /hangup HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"partial\":",
    );
    setTimeout(() => {
      socket.destroy();
      resolve();
    }, 50);
  });
  socket.on("error", () => resolve());
});

// 2. The same process must still answer.
await new Promise((resolve) => setTimeout(resolve, 100));
const response = await fetch(`http://127.0.0.1:${port}/after`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ hello: "world" }),
  signal: AbortSignal.timeout(5_000),
});
assert.equal(response.status, 200, "the server survived the hang-up");
const body = await response.json();
assert.equal(body.ok, true);

server.close();
console.log("body hangup proof ok: partial upload did not kill the server, next request served");
