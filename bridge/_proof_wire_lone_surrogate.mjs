#!/usr/bin/env node
// @proof-kind offline
// 2026-12-14: a truncation through an emoji left a lone surrogate; every
// request of that chat was refused with 400 "lone leading surrogate in hex
// escape" and the chat could not continue. The wire serializer must never
// emit an unpaired \uD800-\uDFFF escape, and must leave valid text unchanged.
import { elideStale } from "./stale-elide.mjs";
import { fitBodyToLimit } from "./body-fit.mjs";
import { stringifyWireBody } from "./wire-json.mjs";

let pass = 0, fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const LONE = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;

// 1. stale-elide keeps head=500: put the emoji's high half at index 499.
const result = "x".repeat(499) + "\u{1F4CA}" + "y".repeat(5000);
const messages = [
  { role: "user", content: "start" },
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Shell", input: { command: "ls" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: result }] },
  { role: "assistant", content: [{ type: "text", text: "ok" }] },
  { role: "user", content: "z".repeat(300000) },
];
const elided = elideStale(messages, { keepTailChars: 1000, jumpChars: 100 });
check("elide cut the emoji result", elided.boundary > 0 && /\\ud83d/i.test(JSON.stringify(elided.messages)), "precondition: plain JSON.stringify emits a lone escape");
const wire = stringifyWireBody({ model: "m", messages: elided.messages });
check("wire body has no lone surrogate escape after elide", !LONE.test(wire));
check("wire body round-trips", JSON.parse(wire).messages.length === elided.messages.length);

// 2. body-fit keeps head=2000: same failure through its truncator.
const big = "a".repeat(1999) + "\u{1F600}" + "b".repeat(20000);
const fitMsgs = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: big }] }];
for (let i = 0; i < 14; i += 1) fitMsgs.push({ role: i % 2 ? "user" : "assistant", content: "k" });
const fitted = fitBodyToLimit({ messages: fitMsgs }, { budget: 1000 });
check("body-fit truncated through the emoji", fitted.resultsTruncated > 0 && /\\ud83d/i.test(JSON.stringify(fitted.body)));
check("wire body has no lone surrogate escape after body-fit", !LONE.test(stringifyWireBody(fitted.body)));

// 3. Valid text, including paired emoji and object keys, is byte-identical (cache-stable).
const clean = { system: [{ type: "text", text: "héllo \u{1F4CA} §63 — ok" }], messages: [{ role: "user", content: [{ type: "text", text: "\u{1F600}".repeat(50) }] }], tools: [] };
check("valid body is byte-identical to JSON.stringify", stringifyWireBody(clean) === JSON.stringify(clean));

// 4. A lone low half and a lone high half at end of string are both repaired.
const edge = stringifyWireBody({ a: "end\uD83D", b: "\uDE00start", c: ["x\uD800y"] });
check("edge halves repaired", !LONE.test(edge) && JSON.parse(edge).a === "end\uFFFD", edge);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
