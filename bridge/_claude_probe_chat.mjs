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

let sessionKey = null;
let orgId = "b79b5a8f-fb50-46f9-a880-cca896a65ad6";
const jar = [];
for (const row of db.prepare("select host_key, name, encrypted_value from cookies").all()) {
  if (!String(row.host_key).includes("claude.ai")) continue;
  const value = openValue(row.encrypted_value);
  if (!value) continue;
  if (row.name === "sessionKey") sessionKey = value;
  if (row.name === "lastActiveOrg") orgId = value;
  jar.push(`${row.name}=${value}`);
}
if (!sessionKey) {
  console.log(JSON.stringify({ ok: false, reason: "no-session" }));
  process.exit(2);
}

const headers = {
  "Content-Type": "application/json",
  Accept: "text/event-stream, application/json",
  Cookie: jar.join("; "),
  Origin: "https://claude.ai",
  Referer: "https://claude.ai/new",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/3.6556.2 Chrome/140.0.7339.249 Electron/44.9.3 Safari/537.36",
};
const uuid = randomUUID();
const created = await fetch(`https://claude.ai/api/organizations/${orgId}/chat_conversations`, {
  method: "POST",
  headers,
  body: JSON.stringify({ uuid, name: "" }),
});
const createdText = await created.text();
let createdJson = null;
try { createdJson = JSON.parse(createdText); } catch { createdJson = null; }
const report = {
  cookies: jar.length,
  createStatus: created.status,
  createKeys: createdJson && typeof createdJson === "object" ? Object.keys(createdJson) : [],
  createError: createdJson?.error?.message || createdJson?.detail || createdText.slice(0, 160),
};
if (!created.ok) {
  console.log(JSON.stringify(report));
  process.exit(3);
}
const done = await fetch(`https://claude.ai/api/organizations/${orgId}/chat_conversations/${uuid}/completion`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    prompt: "Reply with the single word pong.",
    parent_message_uuid: "00000000-0000-4000-8000-000000000000",
    timezone: "America/Chicago",
    attachments: [],
    files: [],
    sync_sources: [],
    rendering_mode: "messages",
    locale: "en-US",
  }),
});
const body = await done.text();
const events = [];
for (const line of body.split("\n")) {
  if (!line.startsWith("data:")) continue;
  const data = line.slice(5).trim();
  if (!data || data === "[DONE]") continue;
  try {
    const json = JSON.parse(data);
    events.push(json.type || Object.keys(json).slice(0, 6).join(","));
  } catch {
    events.push("text");
  }
}
report.completionStatus = done.status;
report.eventCount = events.length;
report.events = [...new Set(events)].slice(0, 20);
report.bodyHead = done.ok ? "" : body.slice(0, 240);
console.log(JSON.stringify(report));
