// Output-side stats over the last N hours: output vs thinking tokens per request,
// and the distribution, per model.
import { readFileSync } from "node:fs";
const hours = Number(process.argv[2] || 3);
const since = Date.now() - hours * 3600e3;
const rows = readFileSync(new URL("./claude-wire.log", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && Date.parse(r.at) >= since && r.outputTokens !== undefined && r.transport === "api");
const by = {};
for (const r of rows) {
  const m = (by[r.model] ||= { n: 0, out: 0, think: 0, read: 0, outs: [] });
  m.n += 1; m.out += r.outputTokens || 0; m.think += r.thinkingTokens || 0; m.read += r.cacheRead || 0; m.outs.push(r.outputTokens || 0);
}
for (const [model, m] of Object.entries(by)) {
  m.outs.sort((a, b) => a - b);
  const q = (p) => m.outs[Math.min(m.outs.length - 1, Math.floor(p * m.outs.length))];
  console.log(`${model} n=${m.n} out=${m.out} (think ${m.think}, ${(100 * m.think / (m.out || 1)).toFixed(0)}%) avgOut=${Math.round(m.out / m.n)} p50=${q(0.5)} p90=${q(0.9)} max=${q(0.999)} avgRead=${Math.round(m.read / m.n)}`);
}
