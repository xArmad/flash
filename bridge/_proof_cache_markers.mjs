/**
 * Does apiRequestBody produce the right cache_control markers across every
 * the engine/Cursor input shape?
 *
 * §49 (2026-10-31) redesigned this layer: regardless of what the engine placed, the
 * bridge strips the engine's message markers and the engine's non-last system markers, then
 * unconditionally places rolling markers at `[N-3]` and `[N-1]` on messages
 * (both 5m), and upgrades `tools[last]` and `system[last]` to 1h. The point
 * is to make the layout independent of the engine's drifting single marker so turn-
 * to-turn cache hits survive the +2-messages/turn growth pattern.
 *
 *   A) the engine sends NO markers at all.
 *      Expect: tools[last]+system[last] at 1h, messages[0]+messages[2] at 5m
 *      (N-3=0 and N-1=2 for the 3-message fixture).
 *   B) the engine sends 5m markers on tools+system only.
 *      Expect: tools[last]+system[last] upgraded to 1h, PLUS fresh rolling
 *      markers at messages[0] and messages[2] (§49 is unconditional).
 *   C) the engine sends a 5m marker on message[2] only.
 *      Expect: the engine's message marker stripped, replaced with §49's own at
 *      messages[0] and messages[2]; tools[last]+system[last] get 1h.
 *   D) the engine sends 4 markers already (full cap: tools, system[0], msgs[1], msgs[2]).
 *      Expect: the engine's message/system[0] markers stripped (§49 pre-step),
 *      tools[last]+system[last] upgraded to 1h, §49 places messages[0] +
 *      messages[2] at 5m. Final: 4 markers total.
 */
import * as mod from "./claude-desktop.mjs";

const seen = { body: null };
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/v1/messages")) {
    seen.body = init?.body ? JSON.parse(init.body) : null;
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_start", message: { id: "t", type: "message", role: "assistant", content: [], model: "t", usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`));
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  throw new Error("unexpected url " + url);
};

function describeMarkers(body) {
  const out = { tools: [], system: [], messages: [] };
  const describe = (b) => b?.cache_control ? `${b.cache_control.type}/${b.cache_control.ttl || "5m"}` : null;
  if (Array.isArray(body?.tools)) body.tools.forEach((t, i) => { const m = describe(t); if (m) out.tools.push({ i, m }); });
  if (Array.isArray(body?.system)) body.system.forEach((s, i) => { const m = describe(s); if (m) out.system.push({ i, m }); });
  if (Array.isArray(body?.messages)) {
    body.messages.forEach((msg, i) => {
      if (!Array.isArray(msg.content)) return;
      msg.content.forEach((block, j) => { const m = describe(block); if (m) out.messages.push({ i, j, m }); });
    });
  }
  const total = out.tools.length + out.system.length + out.messages.length;
  return { ...out, total };
}

async function run(name, body) {
  seen.body = null;
  try {
    await mod.openCompletion(body, "", null);
  } catch (e) { /* expected: our fake stream closes */ }
  const got = describeMarkers(seen.body);
  console.log(`\n== ${name} ==`);
  console.log(JSON.stringify(got, null, 2));
  return got;
}

const baseTools = [{ name: "echo", description: "e", input_schema: { type: "object", properties: {} } }];
const baseSystem = "You are Claude Code, Anthropic's official CLI for Claude.";
const baseMessages = () => ([
  { role: "user", content: [{ type: "text", text: "hi" }] },
  { role: "assistant", content: [{ type: "text", text: "ok" }] },
  { role: "user", content: [{ type: "text", text: "again" }] },
]);

const A = await run("A) no markers", {
  model: "claude-opus-4-7", max_tokens: 50,
  system: baseSystem, tools: baseTools, messages: baseMessages(),
});

const B = await run("B) 5m on tools+system", {
  model: "claude-opus-4-7", max_tokens: 50,
  system: [{ type: "text", text: baseSystem, cache_control: { type: "ephemeral" } }],
  tools: [{ ...baseTools[0], cache_control: { type: "ephemeral" } }],
  messages: baseMessages(),
});

const C = await run("C) 5m on messages only", {
  model: "claude-opus-4-7", max_tokens: 50,
  system: baseSystem, tools: baseTools,
  messages: (() => {
    const m = baseMessages();
    m[2].content[0] = { ...m[2].content[0], cache_control: { type: "ephemeral" } };
    return m;
  })(),
});

const D = await run("D) 4 markers already set", {
  model: "claude-opus-4-7", max_tokens: 50,
  system: [{ type: "text", text: baseSystem, cache_control: { type: "ephemeral" } }],
  tools: [{ ...baseTools[0], cache_control: { type: "ephemeral" } }],
  messages: (() => {
    const m = baseMessages();
    m[1].content[0] = { ...m[1].content[0], cache_control: { type: "ephemeral" } };
    m[2].content[0] = { ...m[2].content[0], cache_control: { type: "ephemeral" } };
    return m;
  })(),
});

const checks = [
  ["A tools→1h", A.tools.length === 1 && A.tools[0].m === "ephemeral/1h"],
  ["A system→1h", A.system.length === 1 && A.system[0].m === "ephemeral/1h"],
  ["A messages 2x5m", A.messages.length === 2 && A.messages.every(x => x.m === "ephemeral/5m")],
  ["A total ≤ 4", A.total <= 4],
  ["B tools upgraded 1h", B.tools.length === 1 && B.tools[0].m === "ephemeral/1h"],
  ["B system upgraded 1h", B.system.length === 1 && B.system[0].m === "ephemeral/1h"],
  ["B §49 places msgs[0]+msgs[2] 5m", B.messages.length === 2 && B.messages.every(x => x.m === "ephemeral/5m") && B.messages[0].i === 0 && B.messages[1].i === 2],
  ["C tools added 1h", C.tools.length === 1 && C.tools[0].m === "ephemeral/1h"],
  ["C system added 1h", C.system.length === 1 && C.system[0].m === "ephemeral/1h"],
  ["C §49 strips caller msg mark, places msgs[0]+msgs[2] 5m", C.messages.length === 2 && C.messages.every(x => x.m === "ephemeral/5m") && C.messages[0].i === 0 && C.messages[1].i === 2],
  ["C total ≤ 4", C.total <= 4],
  ["D tools upgraded 1h", D.tools.length === 1 && D.tools[0].m === "ephemeral/1h"],
  ["D system upgraded 1h", D.system.length === 1 && D.system[0].m === "ephemeral/1h"],
  ["D msg markers stay 5m", D.messages.length === 2 && D.messages.every(x => x.m === "ephemeral/5m")],
  ["D total ≤ 4", D.total <= 4],
];
console.log("\n== Summary ==");
let pass = 0, fail = 0;
for (const [name, ok] of checks) { console.log(`${ok ? "  OK  " : "FAIL  "} ${name}`); ok ? pass++ : fail++; }
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
