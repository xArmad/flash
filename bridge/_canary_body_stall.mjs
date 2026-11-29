/**
 * Live canary for the request-body deadline, against the running slot.
 *
 * On 2026-10-27 a 311 KB order body stopped arriving and the slot sent no
 * response headers for the proxy's whole 300 s idle window, while `/health`
 * answered. `body-read.mjs` now answers 408 inside 45 s. The staging proof
 * covers the server; this proves the deployed process has the same bound.
 *
 * It opens its own connection and never touches a chat: the body is truncated
 * on purpose and the order is invalid, so no model turn can start.
 *
 * Run: node _canary_body_stall.mjs
 * Exit: 0 when the live slot answers 408 inside the bound.
 */
import { connect } from "node:net";

const port = Number(process.env.PI_SLOT_PORT || 8766);
const session = `body-canary-${Date.now()}`;
const declared = 100_000;
const boundMs = 75_000;
const started = Date.now();

const answer = await new Promise((resolve, reject) => {
  const socket = connect(port, "127.0.0.1", () => {
    socket.write(
      "POST /v1/chat/completions HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Type: application/json\r\n" +
        `Content-Length: ${declared}\r\n` +
        `X-Reversecursor-Session: ${session}\r\n` +
        "\r\n" +
        '{"messages":[',
    );
  });
  let text = "";
  const timer = setTimeout(() => {
    socket.destroy();
    reject(new Error(`the live slot did not answer inside ${boundMs}ms`));
  }, boundMs);
  socket.on("data", (chunk) => {
    text += chunk.toString("utf8");
  });
  socket.on("error", () => {
    // the slot closes the connection after answering
  });
  socket.on("close", () => {
    clearTimeout(timer);
    resolve(text);
  });
});

const waited = Date.now() - started;
const status = (answer.match(/^HTTP\/1\.1 (\d+)/) || [])[1] || "";
console.log(JSON.stringify({ session, status, waited, head: answer.slice(0, 160) }));
if (status !== "408") {
  console.error(`body stall canary failed: expected 408, got ${status || "no response"}`);
  process.exit(1);
}
console.log(`body stall canary ok: the live slot answered 408 in ${waited}ms for a truncated ${declared}-byte body`);
