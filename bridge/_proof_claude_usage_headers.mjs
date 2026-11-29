// @proof-kind live  (real Anthropic request with the live OAuth token)
import { openCompletion } from "./claude-desktop.mjs";

const opened = await openCompletion({
  model: "claude-haiku-5-5",
  max_tokens: 8,
  messages: [{ role: "user", content: "Reply with the single word pong." }],
}, "usage-probe");
const headers = [];
for (const [name, value] of opened.response.headers) {
  if (!/rate|util|usage|limit|quota/i.test(name)) continue;
  const safe = /^-?\d+(\.\d+)?$/.test(value) || /^(allowed|rejected|warning)$/i.test(value)
    ? value
    : "present";
  headers.push({ name, value: safe });
}
const reader = opened.response.body.getReader();
const decoder = new TextDecoder();
let raw = "";
const deadline = Date.now() + 20000;
while (Date.now() < deadline) {
  const { done, value } = await reader.read();
  if (done) break;
  raw += decoder.decode(value, { stream: true });
  if (raw.includes("message_stop") || raw.length > 12000) break;
}
await reader.cancel();
const types = [...raw.matchAll(/"type"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
const unique = [...new Set(types)].slice(0, 20);
const interesting = [];
for (const block of raw.split("\n\n")) {
  const dataLine = block.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) continue;
  let event;
  try { event = JSON.parse(dataLine.slice(5).trim()); } catch { continue; }
  if (event?.type !== "message_limit" && event?.type !== "within_limit") continue;
  interesting.push(event);
}
console.log(JSON.stringify({
  status: opened.response.status,
  headers,
  events: unique,
  limits: interesting,
  pong: raw.includes("pong"),
}));
