#!/usr/bin/env node
// @proof-timeout 60000 — the real the engine replay takes ~14.4s alone; the default
// 15s cap kills it under full-suite load after all 23 checks have printed.
// §63 proof: stale tool-output elision is cache-stable, valid, and saves.
// A = unit checks, B = real the engine session replay (every request of the active
// chain), C = wiring in claude-desktop.mjs.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { elideStale, elisionBoundary, KEEP_TAIL_CHARS, JUMP_CHARS, shouldElideForWindow } from "./stale-elide.mjs";
import { dedupeContext } from "./context-dedupe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

// ---------- A. unit ----------
const big = (ch, n) => ch.repeat(n);
function synth(turns) {
  const msgs = [{ role: "user", content: [{ type: "text", text: "start" }] }];
  for (let t = 0; t < turns; t += 1) {
    msgs.push({ role: "assistant", content: [
      { type: "thinking", thinking: `t${t}`, signature: big("s", 800) },
      { type: "tool_use", id: `u${t}`, name: t % 7 === 0 ? "memory" : t % 3 === 0 ? "write" : "bash", input: t % 3 === 0 ? { path: `f${t}`, content: big("w", 6000) } : { command: "ls" } },
    ] });
    msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `u${t}`, content: [{ type: "text", text: `HEAD${t}` + big("x", 9000) + `TAIL${t}` }] }] });
    if (t % 10 === 9) msgs.push({ role: "assistant", content: [{ type: "text", text: `done ${t}` }] }, { role: "user", content: [{ type: "text", text: `next ${t}` }] });
  }
  return msgs;
}
const small = synth(10);
const rs = elideStale(small);
check("A1 short history untouched", rs.boundary === 0 && rs.messages === small);

const long = synth(160);
const r = elideStale(long);
check("A2 long history gets a boundary", r.boundary > 0, `boundary=${r.boundary}/${long.length} saved=${r.saved}`);
const tailStart = r.boundary;
check("A3 tail after boundary is byte-identical", JSON.stringify(r.messages.slice(tailStart)) === JSON.stringify(long.slice(tailStart)));
const tailChars = JSON.stringify(long.slice(tailStart)).length;
check("A4 protected tail >= KEEP_TAIL_CHARS", tailChars >= KEEP_TAIL_CHARS, `tail=${tailChars}`);
const pre = r.messages.slice(0, r.boundary);
const task = long.slice(0, r.boundary + 1).findLastIndex((m) => m.role === "user" && m.content[0].type === "text");
const thinks = (m) => m.content.some((b) => b.type === "thinking");
check("A5 thinking is dropped up to the last request before the boundary, and kept from there on",
  task > 0 && !r.messages.slice(0, task).some(thinks) && r.messages.slice(task).filter((m) => m.role === "assistant" && m.content[0].type !== "text").every(thinks), `task=${task}`);
const memRes = pre.flatMap((m) => m.content).filter((b) => b.type === "tool_result" && b.tool_use_id === "u0");
check("A6 memory tool result exempt", memRes.length === 1 && memRes[0].content[0].text.length > 9000);
const bashRes = pre.flatMap((m) => m.content).find((b) => b.type === "tool_result" && b.tool_use_id === "u1");
check("A7 elided result keeps head+tail+marker", bashRes && /^HEAD1/.test(bashRes.content[0].text) && /TAIL1$/.test(bashRes.content[0].text) && /omitted to save context/.test(bashRes.content[0].text) && bashRes.content[0].text.length < 1200);
const w = pre.flatMap((m) => m.content).find((b) => b.type === "tool_use" && b.id === "u3");
check("A8 write input elided, path kept", w && w.input.path === "f3" && w.input.content.length < 600);
const ids = (ms) => ms.flatMap((m) => m.content).filter((b) => b.type === "tool_use" || b.type === "tool_result").map((b) => b.id || b.tool_use_id).join(",");
check("A9 every tool_use/tool_result pair and id survives", ids(r.messages) === ids(long));
check("A10 roles/order unchanged, no empty content", r.messages.length === long.length && r.messages.every((m, i) => m.role === long[i].role && m.content.length > 0));
check("A11 input not mutated", JSON.stringify(long) === JSON.stringify(synth(160)));
// cache_control must not move the boundary
const marked = long.map((m, i) => (i === long.length - 1 || i === long.length - 3 ? { ...m, content: m.content.map((b, j) => (j === m.content.length - 1 ? { ...b, cache_control: { type: "ephemeral" } } : b)) } : m));
check("A12 cache_control markers do not move the boundary", elisionBoundary(marked) === r.boundary);
const mk = elideStale(marked);
check("A13 cache_control preserved on output", mk.messages[long.length - 1].content.at(-1).cache_control?.type === "ephemeral");
// prefix stability on synthetic growth
let unstableA = 0, jumpsA = 0, prevB = 0, prevOut = null;
for (let k = 4; k <= long.length; k += 1) {
  const o = elideStale(long.slice(0, k));
  if (o.boundary < prevB) unstableA += 1000;
  if (o.boundary !== prevB) jumpsA += 1;
  else if (prevOut) for (let i = 0; i < prevOut.length; i += 1) if (JSON.stringify(prevOut[i]) !== JSON.stringify(o.messages[i])) unstableA += 1;
  prevB = o.boundary; prevOut = o.messages;
}
check("A14 synthetic growth: boundary monotone, prefix byte-stable between jumps", unstableA === 0, `jumps=${jumpsA}`);

// §156: do not jump a large-but-not-overflowing chat. The live 2026-11-15
// 00:02 request was 1.14M chars + 101,652 system/tools chars (~354k tokens)
// on a 1M window; the jump cost 170,970 write tokens to save ~71k read
// tokens per later turn.
const liveChars = 1_140_851 + 43_064 + 58_588;
const liveGate = shouldElideForWindow({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(1_140_851) }] }], contextWindow: 1_000_000, extraChars: 43_064 + 58_588 });
check("A15 live 1.14M-char Fable chat is below the 600k-token elide floor",
  liveGate.should === false && liveGate.floor === 600_000, `estimate=${liveGate.estimate} floor=${liveGate.floor}`);
const nearWindow = shouldElideForWindow({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(2_200_000) }] }], contextWindow: 1_000_000, extraChars: 100_000 });
check("A16 a near-window chat still elides", nearWindow.should === true, `estimate=${nearWindow.estimate} floor=${nearWindow.floor}`);
const smallWindowBelow = shouldElideForWindow({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(180_000) }] }], contextWindow: 200_000, extraChars: 20_000 });
const smallWindowAbove = shouldElideForWindow({ messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(500_000) }] }], contextWindow: 200_000, extraChars: 20_000 });
check("A17 the floor scales with a 200k model window",
  smallWindowBelow.should === false && smallWindowAbove.should === true,
  `below=${smallWindowBelow.estimate}/${smallWindowBelow.floor} above=${smallWindowAbove.estimate}/${smallWindowAbove.floor}`);
check("A18 live estimate is the measured ~355k tokens (JSON envelope included)", liveGate.estimate >= 354_000 && liveGate.estimate <= 356_000, `estimate=${liveGate.estimate}`);

// Sections that replayed the the engine agent's session files are gone: Flash has no the engine.

// ---------- C. wiring ----------
const src = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");
check("C1 claude-desktop imports elideStale", /import \{ elideStale, shouldElideForWindow \} from "\.\/stale-elide\.mjs"/.test(src));
const iDedupe = src.indexOf("dedupeContext(body.messages)");
const iElide = src.indexOf("elideStale(body.messages)");
const iSerialize = src.indexOf("let serializedBody = stringifyWireBody(body)");
check("C2 elision runs on the built body (after the transport's dedupe) and before serialization",
  iDedupe > 0 && iElide > iDedupe && iSerialize > iElide);
check("C3 elision stats logged on the wire row", /markerInfo\.staleElide\s*=/.test(src));
check("C5 stale-elide is gated by the model window", /shouldElideForWindow\(\{ messages: body\.messages/.test(src));
check("C6 a window skip is explained on the wire row", /skipped: "window"/.test(src) && /markerInfo\.staleElide/.test(src));

console.log(`\n${pass}/${pass + fail} passed (KEEP_TAIL_CHARS=${KEEP_TAIL_CHARS} JUMP_CHARS=${JUMP_CHARS})`);
process.exitCode = fail ? 1 : 0;
