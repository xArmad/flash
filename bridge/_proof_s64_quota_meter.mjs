// §64 proof: (A) wire rows carry the 5h meter; (B) the fitter recovers known
// weights from synthetic quantized data.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { intervals, chunk, nnls } from "./_quota_weights.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const check = (n, ok, x = "") => { ok ? pass++ : fail++; console.log(`${ok ? "OK  " : "FAIL"} ${n}${x ? "  " + x : ""}`); };

const src = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");
check("A1 reads anthropic-ratelimit-unified-5h-utilization", src.includes('"anthropic-ratelimit-unified-5h-utilization"'));
check("A2 row.rl written in noteWire", /if \(markerInfo\.rl\) row\.rl = markerInfo\.rl;/.test(src));
const fn = src.slice(src.indexOf("async function openApiCompletion"));
check("A3 rl captured before the request row is logged", fn.indexOf("markerInfo.rl = {") > 0 && fn.indexOf("markerInfo.rl = {") < fn.indexOf('noteWire({ model, effort, status: response.status, promptChars, transport: "api"'));
check("A4 missing/garbage header leaves no rl (Number.isFinite guard)", /Number\.isFinite\(v\) \? v : undefined/.test(fn));

// synthetic: true weights read=1e-7 write=1.25e-6 out=5e-6 per token; quantize readings to 0.01
const W = { read: 1e-7, write: 1.25e-6, out: 5e-6 };
let u = 0.1;
const rows = [];
let t = Date.parse("2026-11-01T00:00:00Z");
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
for (let i = 0; i < 600; i += 1) {
  const read = Math.floor(100000 + rnd() * 150000), write = Math.floor(rnd() < 0.1 ? 150000 * rnd() : 3000 * rnd()), out = Math.floor(200 + rnd() * 3000);
  rows.push({ at: new Date(t).toISOString(), requestId: `r${i}`, promptChars: 1, rl: { u5h: Math.round(u * 100) / 100, reset5h: 1 } });
  t += 2000;
  rows.push({ at: new Date(t).toISOString(), requestId: `r${i}`, cacheRead: read, cacheWrite: write, outputTokens: out, inputTokens: 2 });
  u += W.read * read + W.write * write + W.out * out;
  t += 8000;
}
const ivs = intervals(rows);
check("B1 one interval per consecutive reading", ivs.length === 599, `n=${ivs.length}`);
check("B2 each interval carries exactly its request's usage", ivs.every((iv) => iv.n === 1));
const ch = chunk(ivs, 12);
const [wR, wW, wO] = nnls(ch.map((c) => [c.read, c.write, c.out, c.inp]), ch.map((c) => c.dU));
const rel = (a, b) => Math.abs(a - b) / b;
check("B3 recovers output weight within 15%", rel(wO, W.out) < 0.15, `fit=${wO.toExponential(2)}`);
check("B4 recovers write weight within 25%", rel(wW, W.write) < 0.25, `fit=${wW.toExponential(2)}`);
check("B5 recovers read weight within 25%", rel(wR, W.read) < 0.25, `fit=${wR.toExponential(2)}`);
const rolled = intervals([{ at: "2026-11-01T00:00:00Z", rl: { u5h: 0.9, reset5h: 1 } }, { at: "2026-11-01T00:00:10Z", rl: { u5h: 0.01, reset5h: 2 } }]);
check("B6 window rollover interval dropped", rolled.length === 0);
// ---------- §64b: stale-elide sizes ignore thinking ----------
const { elisionBoundary, tokenBearingChars, KEEP_TAIL_CHARS, MIN_RESULT_CHARS } = await import("./stale-elide.mjs");
const think = { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(50_000), signature: "s".repeat(50_000) }, { type: "text", text: "ok" }] };
const plain = { role: "assistant", content: [{ type: "text", text: "ok" }] };
// (a dropped array element serializes as `null`, so allow a few chars)
check("C1 100k chars of thinking size as ~0 token-bearing chars", tokenBearingChars(think) - tokenBearingChars(plain) <= 8, `${tokenBearingChars(think)} vs ${tokenBearingChars(plain)}`);
// a history whose only bulk is thinking must never jump (no token savings)
const thinkHist = [];
for (let i = 0; i < 60; i += 1) {
  thinkHist.push({ role: "user", content: [{ type: "text", text: `q${i}` }] });
  thinkHist.push(think);
}
thinkHist.push({ role: "user", content: [{ type: "text", text: "last" }] });
check("C2 thinking-only bulk never triggers a jump (6M chars of thinking)", elisionBoundary(thinkHist) === 0);
// real tool output still jumps
const toolHist = [];
for (let i = 0; i < 80; i += 1) {
  // a real user turn every 10 tool calls (the boundary only lands on one)
  if (i % 10 === 0) { toolHist.push({ role: "user", content: [{ type: "text", text: `turn ${i}` }] }); }
  toolHist.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "bash", input: { command: "ls" } }] });
  toolHist.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: "y".repeat(5_000) }] }] });
}
toolHist.push({ role: "user", content: [{ type: "text", text: "next" }] });
const c3b = elisionBoundary(toolHist);
check("C3 tool-output bulk still jumps", c3b > 0, `boundary=${c3b} msgs=${toolHist.length}`);
check("C4 live policy constants (100k tail, 800-char min)", KEEP_TAIL_CHARS === 100_000 && MIN_RESULT_CHARS === 800);
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
