#!/usr/bin/env node
// §64: fit what each token type really costs of the subscription's 5-hour
// bucket, from the wire log.
//
// Every API request row carries rl.u5h (the 5h utilization the server
// reported when that request started, §64). Usage rows (same requestId, or
// transport "keepalive") carry cacheRead / cacheWrite / outputTokens /
// inputTokens. Between two consecutive readings in the same 5h window, the
// utilization rose by the cost of everything that ran in between. Readings are
// quantized (the header has 2 decimals), so consecutive intervals are merged
// into chunks of at least CHUNK requests before fitting
//   dU = wRead*read + wWrite*write + wOut*output + wIn*input
// with non-negative least squares. Weights are reported relative to wOut.
//
// Usage: node _quota_weights.mjs [hours=24] [chunk=12]
import { readFileSync } from "node:fs";

const hours = Number(process.argv[2] || 24);
const CHUNK = Number(process.argv[3] || 12);
const since = Date.now() - hours * 3600e3;

export function loadRows(text) {
  return text.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Build [{u5h, reset, t}] readings and usage events, then interval vectors. */
export function intervals(rows) {
  const readings = [];
  const usage = [];
  for (const r of rows) {
    const t = Date.parse(r.at);
    if (r.rl && typeof r.rl.u5h === "number") readings.push({ t, u: r.rl.u5h, reset: r.rl.reset5h });
    if (r.cacheRead !== undefined || r.cacheWrite !== undefined || r.outputTokens !== undefined) {
      usage.push({ t, read: r.cacheRead || 0, write: r.cacheWrite || 0, out: (r.outputTokens || 0), inp: r.inputTokens || 0 });
    }
  }
  readings.sort((a, b) => a.t - b.t);
  usage.sort((a, b) => a.t - b.t);
  const out = [];
  let ui = 0;
  for (let k = 0; k + 1 < readings.length; k += 1) {
    const a = readings[k], b = readings[k + 1];
    // usage rows land a few seconds after their request; attribute usage
    // whose row time falls in (a.t, b.t] to this interval.
    const v = { read: 0, write: 0, out: 0, inp: 0, n: 0 };
    while (ui < usage.length && usage[ui].t <= b.t) {
      if (usage[ui].t > a.t) { v.read += usage[ui].read; v.write += usage[ui].write; v.out += usage[ui].out; v.inp += usage[ui].inp; v.n += 1; }
      ui += 1;
    }
    if (a.reset !== b.reset) continue; // window rolled over
    out.push({ dU: b.u - a.u, ...v });
  }
  return out;
}

export function chunk(ivs, size) {
  const res = [];
  let cur = null;
  for (const iv of ivs) {
    cur = cur || { dU: 0, read: 0, write: 0, out: 0, inp: 0, n: 0, k: 0 };
    for (const key of ["dU", "read", "write", "out", "inp", "n"]) cur[key] += iv[key];
    cur.k += 1;
    if (cur.k >= size) { res.push(cur); cur = null; }
  }
  return res;
}

/** Non-negative least squares by projected coordinate descent (4 vars). */
export function nnls(X, y, iters = 20000) {
  const p = X[0].length;
  const w = new Array(p).fill(0);
  const scale = new Array(p).fill(0).map((_, j) => Math.sqrt(X.reduce((s, r) => s + r[j] * r[j], 0)) || 1);
  const Xs = X.map((r) => r.map((v, j) => v / scale[j]));
  for (let it = 0; it < iters; it += 1) {
    for (let j = 0; j < p; j += 1) {
      let num = 0, den = 0;
      for (let i = 0; i < Xs.length; i += 1) {
        let pred = 0;
        for (let q = 0; q < p; q += 1) if (q !== j) pred += Xs[i][q] * w[q];
        num += Xs[i][j] * (y[i] - pred);
        den += Xs[i][j] * Xs[i][j];
      }
      w[j] = den > 0 ? Math.max(0, num / den) : 0;
    }
  }
  return w.map((v, j) => v / scale[j]);
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1].endsWith("_quota_weights.mjs")) {
  const rows = loadRows(readFileSync(new URL("./claude-wire.log", import.meta.url), "utf8")).filter((r) => Date.parse(r.at) >= since);
  const ivs = intervals(rows);
  const chunks = chunk(ivs, CHUNK);
  console.log(`readings intervals=${ivs.length} chunks=${chunks.length} (chunk=${CHUNK})`);
  if (chunks.length < 6) { console.log("not enough data yet"); process.exit(0); }
  const X = chunks.map((c) => [c.read, c.write, c.out, c.inp]);
  const y = chunks.map((c) => c.dU);
  const [wR, wW, wO, wI] = nnls(X, y);
  const tot = { read: 0, write: 0, out: 0, inp: 0, dU: 0 };
  for (const c of chunks) for (const k of Object.keys(tot)) tot[k] += c[k];
  const share = (w, v) => ((100 * w * v) / (wR * tot.read + wW * tot.write + wO * tot.out + wI * tot.inp || 1)).toFixed(1) + "%";
  console.log(`weights per token (5h-utilization units): read=${wR.toExponential(3)} write=${wW.toExponential(3)} out=${wO.toExponential(3)} in=${wI.toExponential(3)}`);
  if (wO > 0) console.log(`relative to output=1: read=${(wR / wO).toFixed(4)} write=${(wW / wO).toFixed(4)} input=${(wI / wO).toFixed(4)}`);
  console.log(`share of bucket spent: read=${share(wR, tot.read)} write=${share(wW, tot.write)} output=${share(wO, tot.out)} input=${share(wI, tot.inp)}`);
  console.log(`observed dU=${tot.dU.toFixed(3)} over ${tot.read} read, ${tot.write} write, ${tot.out} out tokens`);
}
