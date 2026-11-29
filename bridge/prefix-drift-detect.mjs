#!/usr/bin/env node
/**
 * §42 2026-10-30 — Prefix drift detector.
 *
 * One-shot CLI that scans `bridge/claude-wire.log` for cache-hit anomalies
 * and prints a report. Pairs with §41's `systemChars`/`toolsChars` fields
 * so when drift is flagged, the detector points at which segment grew.
 *
 * Why one-shot and not a daemon:
 *   - Daemons are maintenance burden (restart loops, PID files, log rotation
 *     of their own, env survival across reboots). The owner's rule is "the
 *     small stable prefix is why $10 Go lasts" — the discipline is cheap,
 *     the monitoring should match. A one-shot you run after a long session
 *     or when you suspect something's off is sufficient.
 *   - CI/skill integration is trivial: a watcher script can call this once
 *     a minute if the owner wants daemon-shaped behavior later.
 *
 * Usage:
 *   node bridge/prefix-drift-detect.mjs [--window=20] [--min-hit=0.90]
 *                                       [--json] [--since=2026-10-30T00:00]
 *                                       [--log=bridge/claude-wire.log]
 *
 *   --window N     scan the last N request/response pairs (default 20)
 *   --min-hit F    cacheRead/(cacheRead+input) threshold (default 0.90)
 *   --json         emit JSON instead of human-readable text
 *   --since T      only consider rows at or after ISO timestamp T
 *   --log PATH     override the log file (default bridge/claude-wire.log
 *                  relative to this script)
 *
 * Exit code: 0 if no drift, 1 if drift detected (so CI/skill can gate).
 */

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

// ---- argv parsing ----
function parseArgs(argv) {
  const out = { window: 20, minHit: 0.90, json: false, since: null, log: null };
  for (const arg of argv.slice(2)) {
    const m = arg.match(/^--([a-z-]+)(?:=(.*))?$/);
    if (!m) continue;
    const [, key, value] = m;
    if (key === "window") out.window = Math.max(1, Number(value || 20));
    else if (key === "min-hit") out.minHit = Math.max(0, Math.min(1, Number(value || 0.9)));
    else if (key === "json") out.json = true;
    else if (key === "since") out.since = String(value || "");
    else if (key === "log") out.log = String(value || "");
  }
  return out;
}

// ---- wire log reader ----
function readWireLog(logPath) {
  if (!existsSync(logPath)) {
    throw new Error(`wire log not found: ${logPath}`);
  }
  const text = readFileSync(logPath, "utf8");
  const rows = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // Malformed line (partial write, truncated). Skip rather than throw —
      // a half-written row at the tail is normal when the slot is live.
    }
  }
  return rows;
}

// ---- pair request rows with their response rows by requestId ----
// A "request-fired" row has promptChars (+ in §41, systemChars/toolsChars).
// A "response-complete" row has inputTokens / cacheRead / cacheWrite / outputTokens.
// Both share the same requestId.
//
// Returns { pairs: [...], orphans: [...] } where orphans are request rows
// without a matching response. On 2026-10-31T00:09:50 UTC, Bug A fired on
// request req_011CgZLtxcWehdCHJUcPsqDV: the fetch returned 200 (so a
// request-row was written) but the stream closed before message_stop
// fired, so NO response row was ever written. The session .jsonl captured
// usage via message_start, but the wire log did not. Without orphan
// detection, a drift report based purely on pair hit-rates misses the
// event entirely — exactly the failure mode that cost $4.50 and that §42
// is built to catch.
function pairByRequestId(rows) {
  const pairs = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object" || !row.requestId) continue;
    const existing = pairs.get(row.requestId) || { requestId: row.requestId };
    if (row.promptChars != null) {
      existing.request = row;
    } else if (row.cacheRead != null || row.inputTokens != null || row.outputTokens != null) {
      existing.response = row;
    }
    pairs.set(row.requestId, existing);
  }
  const complete = [];
  const orphans = [];
  for (const p of pairs.values()) {
    if (p.response) complete.push(p);
    else if (p.request && !/-retry/i.test(p.request.transport || "")) orphans.push(p);
  }
  complete.sort((a, b) => String(a.response.at).localeCompare(String(b.response.at)));
  orphans.sort((a, b) => String(a.request.at).localeCompare(String(b.request.at)));
  return { pairs: complete, orphans };
}

// ---- compute per-pair cache hit rate ----
function hitRate(response) {
  const read = Number(response.cacheRead) || 0;
  const write = Number(response.cacheWrite) || 0;
  const input = Number(response.inputTokens) || 0;
  // Convention: a "hit" is cacheRead over the sum of everything that
  // COULD have been a hit. Cache writes are tokens we paid full price
  // for; they would show as cacheRead on the NEXT turn if things stay
  // stable. Fresh input (never-seen content) is also non-hit.
  const total = read + write + input;
  if (total === 0) return null; // skip zero-length responses (streaming aborts, etc)
  return { hitRate: read / total, read, write, input, total };
}

// ---- diagnostic: diff system/tools/messages between two request rows ----
// §46 2026-10-31: also diff markerCount / markerMsgIdxs so the next drift
// surfaces whether cache_control markers shifted positions between turns.
function diffRequests(prev, curr) {
  if (!prev?.request || !curr?.request) return null;
  const d = {};
  for (const key of ["promptChars", "systemChars", "toolsChars", "markerCount", "markersInTools", "markersInSystem"]) {
    const prevVal = Number(prev.request[key]) || 0;
    const currVal = Number(curr.request[key]) || 0;
    if (prevVal || currVal) d[key] = { prev: prevVal, curr: currVal, delta: currVal - prevVal };
  }
  // markerMsgIdxs is an array; compare directly with set-ish diff.
  const prevIdxs = Array.isArray(prev.request.markerMsgIdxs) ? prev.request.markerMsgIdxs : null;
  const currIdxs = Array.isArray(curr.request.markerMsgIdxs) ? curr.request.markerMsgIdxs : null;
  if (prevIdxs || currIdxs) {
    const prevSet = new Set(prevIdxs || []);
    const currSet = new Set(currIdxs || []);
    const added = (currIdxs || []).filter((i) => !prevSet.has(i));
    const removed = (prevIdxs || []).filter((i) => !currSet.has(i));
    d.markerMsgIdxs = { prev: prevIdxs, curr: currIdxs, added, removed };
  }
  return d;
}

// ---- main report builder ----
function buildReport({ pairs, orphans }, opts) {
  const windowed = pairs.slice(-opts.window);
  const alerts = [];
  const stats = [];
  for (let i = 0; i < windowed.length; i += 1) {
    const pair = windowed[i];
    const h = hitRate(pair.response);
    if (!h) continue;
    const row = {
      at: pair.response.at,
      requestId: pair.requestId,
      hitRate: Number(h.hitRate.toFixed(4)),
      read: h.read,
      write: h.write,
      input: h.input,
      total: h.total,
    };
    stats.push(row);
    if (h.hitRate < opts.minHit) {
      // Drift! Diff against the previous pair to identify the culprit segment.
      const prev = i > 0 ? windowed[i - 1] : null;
      const diff = diffRequests(prev, pair);
      alerts.push({
        at: row.at,
        requestId: row.requestId,
        hitRate: row.hitRate,
        read: row.read,
        write: row.write,
        input: row.input,
        total: row.total,
        prior: prev ? { at: prev.response?.at, requestId: prev.requestId } : null,
        diff,
        culprit: identifyCulprit(diff),
      });
    }
  }
  const hitAvg = stats.length ? stats.reduce((s, r) => s + r.hitRate, 0) / stats.length : null;
  // Orphan window: anything in the --since range (or whole log) that
  // didn't get a response row. Deliberately NOT bounded by the pair
  // window: the Bug A orphan on 2026-10-31T00:09:50 would be lost if we
  // used the earliest completed-pair timestamp as the floor, because
  // completed pairs AFTER the orphan moved the window past it. The
  // `--since` cutoff is the right floor — the pair window is only for
  // "how many recent completed pairs do we care about."
  const windowedOrphans = (orphans || []);
  return {
    scanned: pairs.length,
    orphansScanned: (orphans || []).length,
    windowSize: windowed.length,
    minHit: opts.minHit,
    alerts,
    orphans: windowedOrphans.map((o) => ({
      at: o.request.at,
      requestId: o.requestId,
      promptChars: o.request.promptChars || 0,
      systemChars: o.request.systemChars || 0,
      toolsChars: o.request.toolsChars || 0,
      transport: o.request.transport || null,
      model: o.request.model || null,
    })),
    stats,
    avgHitRate: hitAvg != null ? Number(hitAvg.toFixed(4)) : null,
  };
}

// Pick the single segment with the biggest absolute delta — that's the
// "most likely culprit" for cache invalidation. If no §41 data (prior
// to the restart that activates it), returns "unknown-no-s41-data".
function identifyCulprit(diff) {
  if (!diff || Object.keys(diff).length === 0) return "unknown-no-prior";
  const hasSysOrTools = diff.systemChars || diff.toolsChars;
  if (!hasSysOrTools) {
    return "unknown-no-s41-data"; // request row predates §41 instrumentation
  }
  let max = { key: null, delta: 0 };
  for (const key of ["promptChars", "systemChars", "toolsChars"]) {
    if (!diff[key]) continue;
    if (Math.abs(diff[key].delta) > Math.abs(max.delta)) {
      max = { key, delta: diff[key].delta };
    }
  }
  return max.key || "no-change";
}

// ---- CLI entry point ----
function main() {
  const opts = parseArgs(process.argv);
  const logPath = opts.log
    ? (path.isAbsolute(opts.log) ? opts.log : path.resolve(process.cwd(), opts.log))
    : path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, "$1")), "claude-wire.log");
  let rows;
  try {
    rows = readWireLog(logPath);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(2);
  }
  if (opts.since) {
    rows = rows.filter((r) => String(r.at || "") >= opts.since);
  }
  const pairs = pairByRequestId(rows);
  const report = buildReport(pairs, opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    renderText(report, logPath);
  }
  // Exit 1 if either drift alerts OR orphaned requests (abort signatures)
  // are present in the window.
  process.exit((report.alerts.length > 0 || report.orphans.length > 0) ? 1 : 0);
}

function renderText(report, logPath) {
  console.log(`== prefix drift report ==`);
  console.log(`log:         ${logPath}`);
  console.log(`scanned:     ${report.scanned} rows`);
  console.log(`window:      last ${report.windowSize} pairs`);
  console.log(`min-hit:     ${report.minHit}`);
  console.log(`avg-hit:     ${report.avgHitRate ?? "n/a"}`);
  console.log();
  if (report.alerts.length === 0 && report.orphans.length === 0) {
    console.log(`no drift detected — all pairs above ${report.minHit}, no orphans`);
    return;
  }
  if (report.orphans.length > 0) {
    console.log(`ORPHANS: ${report.orphans.length} request(s) with no response row`);
    console.log(`  (likely stream closed before message_stop — e.g. Bug A pattern)`);
    for (const o of report.orphans) {
      console.log();
      console.log(`  at:           ${o.at}`);
      console.log(`  requestId:    ${o.requestId}`);
      console.log(`  model:        ${o.model ?? "n/a"}  transport: ${o.transport ?? "n/a"}`);
      console.log(`  promptChars:  ${o.promptChars}  systemChars: ${o.systemChars}  toolsChars: ${o.toolsChars}`);
    }
    console.log();
  }
  if (report.alerts.length === 0) return;
  console.log(`DRIFT: ${report.alerts.length} pair(s) below ${report.minHit}`);
  for (const a of report.alerts) {
    console.log();
    console.log(`  at:          ${a.at}`);
    console.log(`  requestId:   ${a.requestId}`);
    console.log(`  hitRate:     ${a.hitRate}  (read=${a.read} write=${a.write} input=${a.input} total=${a.total})`);
    if (a.prior) {
      console.log(`  prior:       ${a.prior.at}  (${a.prior.requestId})`);
    }
    if (a.diff && Object.keys(a.diff).length) {
      for (const [k, v] of Object.entries(a.diff)) {
        if (k === "markerMsgIdxs") {
          // §46: dedicated rendering because this is an array diff
          console.log(`  markerMsgIdxs  prev=${JSON.stringify(v.prev)} curr=${JSON.stringify(v.curr)}`);
          if (v.added?.length) console.log(`                 added=${JSON.stringify(v.added)}`);
          if (v.removed?.length) console.log(`                 removed=${JSON.stringify(v.removed)}`);
          continue;
        }
        const sign = v.delta >= 0 ? "+" : "";
        console.log(`  ${k.padEnd(16)}${v.prev} -> ${v.curr}  (${sign}${v.delta})`);
      }
    }
    console.log(`  culprit:     ${a.culprit}`);
  }
}

// Run as script, but also export functions for the proof script to call.
const invokedDirectly = import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/").replace(/^\//, "")}`
  || import.meta.url.endsWith(path.basename(process.argv[1] || ""));
if (invokedDirectly) main();

export { parseArgs, readWireLog, pairByRequestId, hitRate, diffRequests, buildReport, identifyCulprit };
