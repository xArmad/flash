/**
 * @proof-kind live
 * Live Cmd-K: the editor's StreamCmdK RPC against the running byok service.
 * Same protobuf the Ctrl+K editor sends (context item → CmdKQuery).
 */
import { writeFileSync } from "node:fs";

function varint(n) {
  const out = [];
  let v = n;
  while (v > 127) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}
function msg(field, inner) {
  return Buffer.concat([Buffer.from([(field << 3) | 2]), varint(inner.length), inner]);
}
function str(field, s) {
  return msg(field, Buffer.from(s));
}
function envelope(payload) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length);
  return Buffer.concat([Buffer.from([0]), len, payload]);
}

const query = str(1, "Reply with exactly CMDK_LIVE and no other words.");
const contextItem = msg(6, query);
const cached = msg(1, contextItem);
const options = Buffer.from([0x08, 0x01]);
const request = envelope(Buffer.concat([msg(1, cached), msg(2, options), str(6, "cmdk-live")]));

const res = await fetch("http://127.0.0.1:56374/aiserver.v1.CmdKService/StreamCmdK", {
  method: "POST",
  headers: {
    "content-type": "application/connect+proto",
    "connect-protocol-version": "1",
  },
  body: request,
});
const buf = Buffer.from(await res.arrayBuffer());
const text = buf.toString("utf8");
const ok = res.status === 200 && text.includes("CMDK_LIVE");
const report = { status: res.status, bytes: buf.length, ok, snippet: text.slice(0, 400) };
writeFileSync(new URL("./_proof_cmdk_live.json", import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 2);
