/**
 * @proof-kind live
 * Live RunGenerateImage: description "red square icon" must come back as a
 * 960×360 PNG, not the old 1×1 placeholder.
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

const body = msg(1, Buffer.from("red square icon"));
const res = await fetch("http://127.0.0.1:56374/aiserver.v1.AiService/RunGenerateImage", {
  method: "POST",
  headers: { "content-type": "application/proto" },
  body,
});
const buf = Buffer.from(await res.arrayBuffer());
const text = buf.toString("latin1");
const b64 = text.match(/iVBORw0KGgo[A-Za-z0-9+/=]+/);
let width = 0;
let height = 0;
let pngLen = 0;
if (b64) {
  const png = Buffer.from(b64[0], "base64");
  pngLen = png.length;
  if (png.length > 24 && png.subarray(0, 8).toString("latin1") === "\x89PNG\r\n\x1a\n") {
    width = png.readUInt32BE(16);
    height = png.readUInt32BE(20);
  }
  writeFileSync(new URL("./_proof_red_square.png", import.meta.url), png);
}
const ok = res.status === 200 && width === 960 && height === 360 && pngLen > 1000;
const report = { status: res.status, bytes: buf.length, width, height, pngLen, ok };
writeFileSync(new URL("./_proof_generate_image_raster.json", import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 2);
