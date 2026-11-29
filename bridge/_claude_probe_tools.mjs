import { createDecipheriv, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const key = Buffer.from(readFileSync(0, "utf8").trim(), "base64");
const db = new DatabaseSync(process.env.TEMP + "\\claude-cookies-copy", { readOnly: true });
function openValue(blob) {
  const raw = Buffer.from(blob);
  if (raw.length < 31 || raw.subarray(0, 3).toString() !== "v10") return null;
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(3, 15));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plain = Buffer.concat([decipher.update(raw.subarray(15, raw.length - 16)), decipher.final()]);
  const full = plain.toString("utf8");
  if (!full.includes("\uFFFD")) return full;
  const body = plain.length > 32 ? plain.subarray(32).toString("utf8") : "";
  return body.includes("\uFFFD") ? null : body;
}
const jar = [];
let orgId = "b79b5a8f-fb50-46f9-a880-cca896a65ad6";
for (const row of db.prepare("select host_key, name, encrypted_value from cookies").all()) {
  if (!String(row.host_key).includes("claude.ai")) continue;
  const value = openValue(row.encrypted_value);
  if (!value) continue;
  if (row.name === "lastActiveOrg") orgId = value;
  jar.push(`${row.name}=${value}`);
}
const headers = {
  "Content-Type": "application/json",
  Accept: "text/event-stream, application/json",
  Cookie: jar.join("; "),
  Origin: "https://claude.ai",
  Referer: "https://claude.ai/new",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/3.6556.2 Chrome/140.0.7339.249 Electron/44.9.3 Safari/537.36",
};
function clip(value, depth = 0) {
  if (typeof value === "string") return value.length > 48 ? `str:${value.length}` : value;
  if (Array.isArray(value)) return value.slice(0, 4).map((item) => clip(item, depth + 1));
  if (value && typeof value === "object" && depth < 4) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, depth + 1)]));
  }
  return value;
}
const uuid = randomUUID();
const created = await fetch(`https://claude.ai/api/organizations/${orgId}/chat_conversations`, {
  method: "POST",
  headers,
  body: JSON.stringify({ uuid, name: "", model: "claude-sonnet-5-5" }),
});
if (!created.ok) {
  console.log(JSON.stringify({ create: created.status, body: (await created.text()).slice(0, 180) }));
  process.exit(3);
}
await created.text();
const done = await fetch(`https://claude.ai/api/organizations/${orgId}/chat_conversations/${uuid}/completion`, {
  method: "POST",
  headers,
  signal: AbortSignal.timeout(20000),
  body: JSON.stringify({
    prompt: "Call the echo tool with text pong. Do not answer in prose.",
    parent_message_uuid: "00000000-0000-4000-8000-000000000000",
    timezone: "America/Chicago",
    model: "claude-sonnet-5-5",
    attachments: [],
    files: [],
    sync_sources: [],
    rendering_mode: "messages",
    locale: "en-US",
    tools: [{
      name: "echo",
      description: "Echo the given text.",
      input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    }],
  }),
});
const reader = done.body.getReader();
const decoder = new TextDecoder();
let buf = "";
const samples = [];
try {
  while (samples.length < 16) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try { samples.push(clip(JSON.parse(data))); } catch { samples.push("bad"); }
    }
  }
} catch (error) {
  samples.push({ readError: error.name });
}
console.log(JSON.stringify({ status: done.status, count: samples.length, samples }, null, 2));
