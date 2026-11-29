/**
 * @proof-kind live  (real turn on the live slot, port 8766)
 * A Read of a PNG must reach the model as text plus an image part, and the
 * continuation's HTTP stream must carry the reply and close.
 *
 * This plays Cursor. When the slot hands off the Read, the tool message
 * carries the PNG as an image_url data URL plus a short text part, which is
 * how cursor-byok sends a Read image result. The body is only that tool
 * message, the same shape that used to open a second Pi and leave this
 * stream hanging. The reply has to come from the SSE body, not the session log.
 */
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `tool-image-${Date.now()}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, "_proof_red_square.png");
const png = readFileSync(target).toString("base64");
const headers = {
  authorization: "Bearer pi-slot-local",
  "content-type": "application/json",
  "x-reversecursor-session": session,
};

function post(messages, timeoutMs) {
  const body = JSON.stringify({
    model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
    reasoning_effort: "off",
    stream: true,
    messages,
  });
  return new Promise((resolve) => {
    const chunks = [];
    let status = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      resolve({ status, text, done: text.includes("data: [DONE]") });
    };
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: 8766,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          ...headers,
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        status = res.statusCode || 0;
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", finish);
        res.on("error", finish);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish();
    }, timeoutMs);
    req.on("error", finish);
    req.write(body);
    req.end();
  });
}

function toolCall(sse) {
  let id = "";
  let name = "";
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const calls = JSON.parse(data).choices?.[0]?.delta?.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (call?.id) id = call.id;
        if (call?.function?.name) name = call.function.name;
      }
    } catch {
      // partial SSE line
    }
  }
  return { id, name };
}

function assistantText(sse) {
  let text = "";
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const delta = JSON.parse(data).choices?.[0]?.delta;
      if (delta?.content) text += delta.content;
    } catch {
      // partial SSE line
    }
  }
  return text;
}

const first = await post([
  {
    role: "user",
    content:
      `Workspace Path: C:\\Users\\armad\\Documents\\reversecursor\n\n` +
      `Call the read tool once on file_path ${target}. Then say what color the image is, in one word.`,
  },
], 60000);
const call = toolCall(first.text);
const second = call.id
  ? await post(
      [
        {
          role: "tool",
          tool_call_id: call.id,
          content: [
            { type: "text", text: `Read image file: ${target}` },
            { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
          ],
        },
      ],
      60000,
    )
  : { status: 0, text: "", done: false };

const reply = assistantText(second.text);
const dir = path.join(here, "pi-sessions");
const hit = readdirSync(dir).find((name) => name.includes(session) && name.endsWith(".jsonl"));
const log = hit ? readFileSync(path.join(dir, hit), "utf8") : "";
const imageStored = log.includes(png.slice(0, 48));
const mentionsRed = /\bred\b/i.test(reply);
const readCalled = /^read$/i.test(call.name);
const ok =
  first.status === 200 &&
  readCalled &&
  Boolean(call.id) &&
  second.status === 200 &&
  second.done &&
  mentionsRed &&
  imageStored;

console.log(
  JSON.stringify(
    {
      session,
      firstStatus: first.status,
      call,
      secondStatus: second.status,
      done: second.done,
      reply: reply.trim().slice(0, 500),
      mentionsRed,
      imageStored,
      sessionFile: hit || null,
      ok,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
