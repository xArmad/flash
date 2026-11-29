import { randomUUID } from "node:crypto";
import { headersFor, loadDesktopSessionAsync } from "./claude-desktop.mjs";

const session = await loadDesktopSessionAsync();
const headers = headersFor(session);
const model = "claude-haiku-5-5";

async function readStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
    if (raw.includes("message_stop") || raw.length > 20000) break;
  }
  await reader.cancel();
  let uuid = "";
  for (const block of raw.split("\n\n")) {
    const line = block.split("\n").find((item) => item.startsWith("data:"));
    if (!line) continue;
    try {
      const event = JSON.parse(line.slice(5).trim());
      if (event?.message?.uuid) uuid = event.message.uuid;
    } catch {
      // a partial event is skipped
    }
  }
  const texts = [...raw.matchAll(/"text":"((?:\\.|[^"\\])*)"/g)].map((match) => {
    try { return JSON.parse(`"${match[1]}"`); } catch { return match[1]; }
  });
  return { uuid, text: texts.join(""), status: response.status };
}

const started = performance.now();
const created = await fetch(`https://claude.ai/api/organizations/${session.orgId}/chat_conversations`, {
  method: "POST",
  headers,
  body: JSON.stringify({ uuid: randomUUID(), name: "", model }),
});
const createdBody = await created.json().catch(() => ({}));
const createMs = Math.round(performance.now() - started);
const conversationId = createdBody.uuid;
if (!created.ok || !conversationId) {
  console.log(JSON.stringify({ createStatus: created.status, createMs }));
  process.exit(1);
}

const completionUrl = `https://claude.ai/api/organizations/${session.orgId}/chat_conversations/${conversationId}/completion`;
const firstAt = performance.now();
const first = await readStream(await fetch(completionUrl, {
  method: "POST",
  headers,
  body: JSON.stringify({
    prompt: "Reply with the single word pong.",
    parent_message_uuid: "00000000-0000-4000-8000-000000000000",
    timezone: "America/Chicago",
    model,
    attachments: [],
    files: [],
    sync_sources: [],
    rendering_mode: "messages",
    locale: "en-US",
    tools: [],
  }),
}));
const firstMs = Math.round(performance.now() - firstAt);

const secondAt = performance.now();
const second = await readStream(await fetch(completionUrl, {
  method: "POST",
  headers,
  body: JSON.stringify({
    prompt: "What single word did I just ask you to reply with? Reply with that word only.",
    parent_message_uuid: first.uuid,
    timezone: "America/Chicago",
    model,
    attachments: [],
    files: [],
    sync_sources: [],
    rendering_mode: "messages",
    locale: "en-US",
    tools: [],
  }),
}));
const secondMs = Math.round(performance.now() - secondAt);

console.log(JSON.stringify({
  createStatus: created.status,
  createMs,
  firstStatus: first.status,
  firstMs,
  firstPong: first.text.toLowerCase().includes("pong"),
  hasParent: Boolean(first.uuid),
  secondStatus: second.status,
  secondMs,
  remembered: second.text.toLowerCase().includes("pong"),
}));
