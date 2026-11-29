/**
 * @proof-kind live  (real turns on the live slot)
 * A tool-result request whose last user query changed must not drop that text.
 * The streamed reply has to contain BANANA, and the stream has to close.
 */
import http from "node:http";
const session = `followup-${Date.now()}`;
const headers = {
  authorization: "Bearer pi-slot-local",
  "content-type": "application/json",
  "x-reversecursor-session": session,
};
const workspace = "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n";
const firstUser = {
  role: "user",
  content:
    workspace +
    "You MUST call the read tool exactly once. file_path is " +
    "C:/Users/armad/Documents/reversecursor-playground/_dup_probe.txt. " +
    "No text first.",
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
        headers: { ...headers, "content-length": Buffer.byteLength(body) },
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

function parse(sse) {
  let text = "";
  const tools = new Map();
  for (const line of sse.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      if (d.content) text += d.content;
      if (!Array.isArray(d.tool_calls)) continue;
      for (const call of d.tool_calls) {
        const index = call.index ?? 0;
        const cur = tools.get(index) || { id: "", name: "" };
        if (call.id) cur.id = call.id;
        const name = call.function?.name || call.name;
        if (name) cur.name = name;
        tools.set(index, cur);
      }
    } catch {
      // partial SSE line
    }
  }
  return { text, tools: [...tools.values()] };
}

const first = await post([firstUser], 60000);
const call = parse(first.text).tools.find((tool) => tool.id) || { id: "", name: "" };
let reply = "";
let done = false;
let status = 0;
let rounds = 0;
let pendingId = call.id;
while (pendingId && rounds < 4) {
  rounds += 1;
  const next = await post(
    [
      firstUser,
      {
        role: "user",
        content: `${workspace}<user_query>\nalso say BANANA\n</user_query>`,
      },
      { role: "tool", tool_call_id: pendingId, content: "probe line\n" },
    ],
    60000,
  );
  status = next.status;
  done = next.done;
  const parsed = parse(next.text);
  reply += parsed.text;
  pendingId = parsed.tools.find((tool) => tool.id)?.id || "";
  if (/\bBANANA\b/.test(reply) && done && !pendingId) break;
}

const ok = Boolean(call.id) && status === 200 && done && /\bBANANA\b/.test(reply) && !pendingId;
console.log(
  JSON.stringify(
    {
      session,
      call,
      rounds,
      status,
      done,
      reply: reply.trim().slice(0, 300),
      ok,
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 2);
