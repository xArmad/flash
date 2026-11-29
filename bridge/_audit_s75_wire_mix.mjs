/**
 * §75 — what the last N hours of claude-wire.log were spent on, by transport.
 * Usage: node bridge/_audit_s75_wire_mix.mjs [hours=24]
 * Prints rows, cacheRead, cacheWrite, input, output tokens per transport, plus
 * the share of keepalive cache reads against real-request cache reads.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const hours = Number(process.argv[2] || 24);
const since = Date.now() - hours * 3600_000;
const rows = readFileSync(path.join(here, "claude-wire.log"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((r) => r && Date.parse(r.at) >= since);
const by = new Map();
for (const r of rows) {
  const k = `${r.transport || "?"}:${r.status}`;
  const s = by.get(k) || { rows: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0 };
  s.rows += 1;
  s.cacheRead += r.cacheRead || 0;
  s.cacheWrite += r.cacheWrite || 0;
  s.input += r.inputTokens || 0;
  s.output += r.outputTokens || 0;
  by.set(k, s);
}
console.log(`last ${hours}h: ${rows.length} rows`);
for (const [k, s] of [...by.entries()].sort((a, b) => b[1].rows - a[1].rows)) console.log(k.padEnd(22), JSON.stringify(s));
const ka = [...by.entries()].filter(([k]) => k.startsWith("keepalive")).reduce((n, [, s]) => n + s.cacheRead, 0);
const api = [...by.entries()].filter(([k]) => k.startsWith("api:")).reduce((n, [, s]) => n + s.cacheRead, 0);
console.log(`keepalive cacheRead ${ka} vs api cacheRead ${api} (${api ? Math.round((100 * ka) / api) : 0}%)`);
const perModel = new Map();
for (const r of rows) if (r.transport === "keepalive") perModel.set(r.model, (perModel.get(r.model) || 0) + 1);
console.log("keepalive rows per model:", JSON.stringify([...perModel]));
