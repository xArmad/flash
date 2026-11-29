// §63: shape of thinking blocks stored in the newest Pi anthropic session.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const sessDir = path.join(here, "pi-sessions");
const files = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic"))
  .map((f) => path.join(sessDir, f)).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
const entries = readFileSync(files[0], "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
let n = 0, textChars = 0, sigChars = 0, emptyText = 0, redacted = 0;
const samples = [];
for (const e of entries.slice(-800)) {
  if (e.type !== "message" || e.message.role !== "assistant") continue;
  for (const c of e.message.content || []) {
    if (c.type === "thinking") {
      n += 1; textChars += (c.thinking || "").length; sigChars += (c.thinkingSignature || c.signature || "").length;
      if (!(c.thinking || "").trim()) emptyText += 1;
      if (samples.length < 3) samples.push({ keys: Object.keys(c), thinking: (c.thinking || "").slice(0, 160), sigLen: (c.thinkingSignature || c.signature || "").length, redacted: c.redacted });
      if (c.redacted) redacted += 1;
    }
  }
}
console.log({ blocks: n, textChars, sigChars, emptyText, redacted, avgSig: Math.round(sigChars / Math.max(1, n)) });
console.log(JSON.stringify(samples, null, 1));
// usage of last assistant messages: output tokens vs thinking
const us = entries.filter((e) => e.type === "message" && e.message.role === "assistant" && e.message.usage).slice(-10).map((e) => e.message.usage);
console.log(JSON.stringify(us.slice(-3)));
