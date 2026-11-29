/**
 * @proof-kind live
 * Live TranscribeAudio: SAPI speaks "hello cursor" to a wav, we POST the
 * bytes, Windows Speech must return that phrase.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const wav = path.join(tmpdir(), "rc-proof-stt.wav");
const ps1 = path.join(tmpdir(), "rc-proof-stt-speak.ps1");
writeFileSync(
  ps1,
  `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SetOutputToWaveFile(${JSON.stringify(wav)})
$s.Speak('hello cursor')
$s.Dispose()
`,
);
execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1], {
  stdio: "inherit",
});
const audio = readFileSync(wav);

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
const body = Buffer.concat([msg(1, audio), msg(2, Buffer.from("audio/wav"))]);

const res = await fetch("http://127.0.0.1:56374/aiserver.v1.AiService/TranscribeAudio", {
  method: "POST",
  headers: { "content-type": "application/proto" },
  body,
});
const buf = Buffer.from(await res.arrayBuffer());
const text = buf.toString("utf8");
const ok = res.status === 200 && /hello\s+cursor/i.test(text);
const report = { status: res.status, bytes: buf.length, text, ok };
writeFileSync(new URL("./_proof_voice_stt.json", import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(ok ? 0 : 2);
