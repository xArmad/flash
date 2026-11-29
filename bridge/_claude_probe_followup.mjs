import { openCompletion } from "./claude-desktop.mjs";

async function collect(opened) {
  const reader = opened.response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let uuid = "";
  const types = [];
  const timer = setTimeout(() => reader.cancel().catch(() => {}), 40000);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split(/\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (!types.includes(event.type)) types.push(event.type);
        if (event.type === "message_start") uuid = event.message?.uuid || uuid;
        const delta = event.delta?.text || event.delta?.thinking || "";
        if (delta) text += delta;
        if (event.type === "message_stop") {
          reader.cancel().catch(() => {});
          break;
        }
      }
      if (text.length > 80) break;
    }
  } catch {
    // cancel ends the read
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  if (uuid) opened.remember(uuid);
  return { types, text: text.slice(0, 200), uuid: uuid ? "set" : "missing" };
}

const sid = "followup-probe-" + Date.now();
const task = "The secret word is amber. Reply with exactly: amber";
const first = await openCompletion({
  model: "claude-sonnet-5-5",
  messages: [{ role: "user", content: [{ type: "text", text: task }] }],
}, sid);
const a = await collect(first);
console.log("first", JSON.stringify(a));
const second = await openCompletion({
  model: "claude-sonnet-5-5",
  messages: [
    { role: "user", content: [{ type: "text", text: task }] },
    { role: "assistant", content: [{ type: "text", text: a.text || "amber" }] },
    { role: "user", content: [{ type: "text", text: "What was the secret word? Reply with that one word only." }] },
  ],
}, sid);
const b = await collect(second);
console.log("second", JSON.stringify(b));
console.log("remembered", b.text.toLowerCase().includes("amber") ? "yes" : "no");
