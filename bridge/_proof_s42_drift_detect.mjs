/**
 * §42 2026-10-30 — proof: the prefix-drift detector catches Bug A's
 * orphan request signature in the real `claude-wire.log` on disk.
 *
 * Three layers of proof:
 *   A. Pure unit tests on the exported helpers (parseArgs, pairByRequestId,
 *      hitRate, identifyCulprit, buildReport) against synthetic rows.
 *   B. Live scan of the real `claude-wire.log` — asserts the actual Bug A
 *      request at 2026-10-31T00:09:50.998Z shows up as an orphan with
 *      promptChars > 3_000_000.
 *   C. Simulated drift: a synthetic pair with hitRate=0.1 and §41 fields
 *      must flag as DRIFT and the diff must pinpoint toolsChars as the
 *      culprit (which is what the next Bug A occurrence should show).
 */

import { parseArgs, readWireLog, pairByRequestId, hitRate, diffRequests, buildReport, identifyCulprit } from "./prefix-drift-detect.mjs";
import { existsSync } from "node:fs";
import path from "node:path";

const checks = [];
const check = (name, cond, note = "") => checks.push({ name, pass: !!cond, note });

// ===== A. unit tests =====
// A1 parseArgs defaults
{
  const o = parseArgs(["node", "script"]);
  check("A1a: default window = 20", o.window === 20);
  check("A1b: default minHit = 0.9", o.minHit === 0.9);
  check("A1c: default json = false", o.json === false);
}
// A2 parseArgs overrides
{
  const o = parseArgs(["node", "script", "--window=50", "--min-hit=0.5", "--json", "--since=2026-10-30"]);
  check("A2a: window override", o.window === 50);
  check("A2b: minHit override", o.minHit === 0.5);
  check("A2c: json flag", o.json === true);
  check("A2d: since set", o.since === "2026-10-30");
}

// A3 hitRate math
{
  const h = hitRate({ cacheRead: 900, cacheWrite: 0, inputTokens: 100 });
  check("A3a: hitRate 0.9", Math.abs(h.hitRate - 0.9) < 1e-6);
  check("A3b: total = 1000", h.total === 1000);
}
{
  const h = hitRate({ cacheRead: 0, cacheWrite: 0, inputTokens: 0, outputTokens: 10 });
  check("A3c: zero-input returns null", h === null);
}

// A4 pairByRequestId separates completed vs orphan
{
  const rows = [
    { at: "T1", requestId: "r1", promptChars: 100 },
    { at: "T2", requestId: "r1", cacheRead: 50, inputTokens: 50 },
    { at: "T3", requestId: "r2", promptChars: 200 }, // orphan — no response
    { at: "T4", requestId: "r3", promptChars: 300, transport: "api-retry" }, // retry, SHOULD be excluded from orphans
  ];
  const { pairs, orphans } = pairByRequestId(rows);
  check("A4a: 1 completed pair", pairs.length === 1);
  check("A4b: 1 orphan", orphans.length === 1);
  check("A4c: orphan is r2", orphans[0].requestId === "r2");
  check("A4d: api-retry row not treated as orphan", !orphans.some((o) => o.requestId === "r3"));
}

// A5 identifyCulprit picks the biggest absolute delta
{
  const culprit1 = identifyCulprit({
    promptChars: { prev: 100, curr: 102, delta: 2 },
    systemChars: { prev: 1000, curr: 1000, delta: 0 },
    toolsChars: { prev: 2000, curr: 102000, delta: 100000 },
  });
  check("A5a: picks toolsChars when it dominates", culprit1 === "toolsChars");
  const culprit2 = identifyCulprit({});
  check("A5b: empty diff is unknown-no-prior", culprit2 === "unknown-no-prior");
  const culprit3 = identifyCulprit({ promptChars: { prev: 10, curr: 20, delta: 10 } });
  check("A5c: pre-§41 data is unknown-no-s41-data", culprit3 === "unknown-no-s41-data");
}

// ===== B. live wire log scan =====
const wireLog = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, "$1")), "claude-wire.log");
// Section B replays this machine's own wire log. A fresh clone (CI, a new
// install) has none; that is "no data", not a failure.
if (!existsSync(wireLog)) {
  console.log(`SKIP   B: no local wire log at ${wireLog}`);
} else {
  check("B0: wire log exists at expected location", true);
  const rows = readWireLog(wireLog);
  const { pairs, orphans } = pairByRequestId(rows);
  check("B1: wire log parse produced at least 100 rows", rows.length >= 100, `got ${rows.length}`);
  check("B2: wire log parse produced at least 50 completed pairs", pairs.length >= 50, `got ${pairs.length}`);
  // Bug A orphan: expected signature at 2026-10-31T00:09:50.998Z with
  // promptChars > 3,000,000.
  const bugA = orphans.find((o) => String(o.request.at).startsWith("2026-10-31T00:09:50"));
  check("B3: Bug A orphan detected (00:09:50 UTC)", !!bugA, bugA ? `id=${bugA.requestId}` : "not found");
  if (bugA) {
    check("B4: Bug A orphan has promptChars > 3M", Number(bugA.request.promptChars) > 3_000_000,
      `got ${bugA.request.promptChars}`);
    check("B5: Bug A orphan model is claude-opus-4-7", bugA.request.model === "claude-opus-4-7",
      `got ${bugA.request.model}`);
  }
  // Full-window report asserts: whole-log scan surfaces the orphan
  const report = buildReport({ pairs, orphans }, { window: pairs.length, minHit: 0.9 });
  check("B6: full-log report has 1+ orphans", report.orphans.length >= 1, `got ${report.orphans.length}`);
}

// ===== C. simulated post-§41 drift =====
{
  const rows = [
    // Prior request: 3M messages, 10k system, 50k tools
    { at: "2026-10-31T05:00:00Z", requestId: "sim-prior", transport: "api",
      promptChars: 3_000_000, systemChars: 10_000, toolsChars: 50_000, model: "claude-opus-4-7" },
    // Prior response: healthy cache hit
    { at: "2026-10-31T05:00:05Z", requestId: "sim-prior", cacheRead: 700_000, cacheWrite: 50_000, inputTokens: 1 },
    // Current request: same messages, same system, tools GREW by 100k
    { at: "2026-10-31T05:00:10Z", requestId: "sim-current", transport: "api",
      promptChars: 3_001_000, systemChars: 10_000, toolsChars: 150_000, model: "claude-opus-4-7" },
    // Current response: cache completely missed
    { at: "2026-10-31T05:00:15Z", requestId: "sim-current", cacheRead: 0, cacheWrite: 0, inputTokens: 900_000 },
  ];
  const paired = pairByRequestId(rows);
  const report = buildReport(paired, { window: 10, minHit: 0.90 });
  check("C1: simulated drift flagged", report.alerts.length >= 1, `got ${report.alerts.length} alerts`);
  const alert = report.alerts.find((a) => a.requestId === "sim-current");
  check("C2: sim-current flagged", !!alert);
  if (alert) {
    check("C3: alert hitRate = 0", alert.hitRate === 0);
    check("C4: diff shows toolsChars grew by 100000", alert.diff?.toolsChars?.delta === 100_000);
    check("C5: culprit identified as toolsChars", alert.culprit === "toolsChars");
  }
}

console.log("\n== §42 prefix-drift detector proof ==");
let pass = 0, fail = 0;
for (const r of checks) {
  console.log(`${r.pass ? "  OK  " : "FAIL  "} ${r.name}${r.note ? "  — " + r.note : ""}`);
  r.pass ? pass++ : fail++;
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
