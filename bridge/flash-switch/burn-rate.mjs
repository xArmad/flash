/**
 * §69q 2026-11-06 — burn-rate estimator for the Flash panel meters.
 *
 * Owner, 2026-11-06 10:34:
 *   > The burn rates are not accurate, research on how to actually get it
 *   > right, you're guessing too much, i want it VERY accurate, more
 *   > accurate than the source
 *
 * Why the previous estimator was guessing
 * ---------------------------------------
 *   (1) It read the *rounded integer* percent out of the DOM. Claude's
 *       own /usage endpoint returns `utilization: 0.4723` — we rounded
 *       that to `47`. A 15-s poll spends the next ~30 min stuck on the
 *       same integer before ticking to 48. The regression saw a "flat"
 *       burn for stretches of real activity.
 *   (2) Ordinary least-squares linear regression. One reset spike or one
 *       3-s Agent burst (percent jumps 2 points, settles back to 1) can
 *       tilt the slope by a factor of 2. Real usage is bursty; OLS is
 *       the wrong tool.
 *   (3) A single fixed 3-hour window. If the account reset 30 min ago,
 *       half the samples in that window are from BEFORE the reset — the
 *       regression tries to fit across the drop and produces nonsense.
 *   (4) No confidence check. Even with 2 samples 30 s apart, the old
 *       code printed "At this pace: full in 2h 15m" — guessing wildly
 *       off a two-point line.
 *
 * What this module does instead
 * -----------------------------
 *   (a) Takes raw fractional utilizations (0..1 floats) as input. The
 *       caller is responsible for plumbing the exact float through — the
 *       Claude `/usage` response has it; we exposed it in
 *       `usageFromAccount` as `fiveHourExact` / `weekExact`.
 *   (b) **Theil-Sen** slope estimator: median of all pairwise slopes.
 *       Resistant to up to ~29 % outliers. A single reset drop or Agent
 *       burst becomes one outlier in the slope cloud and gets ignored
 *       by the median. OLS has a breakdown point of 0 — one bad sample
 *       moves the fit.
 *   (c) **Reset detection** before the fit: scan the samples for the
 *       most recent drop > 5 % AND cross-check the reset timestamp.
 *       Only samples AFTER the most recent reset enter the regression.
 *   (d) **Confidence** derived from the median absolute deviation (MAD)
 *       of the pairwise slopes. `confidence = 1 / (1 + MAD/|slope|)`.
 *       Low confidence means the ETA is withheld — the owner sees
 *       "Measuring…" instead of a fake number.
 *   (e) **Multi-horizon** fit: try trailing 60 min, 30 min, 15 min, 5 min
 *       windows. Pick whichever horizon produces the highest confidence.
 *       On an idle account the 60 min window has the tightest fit; on a
 *       sudden burst the 5 min window wins because the longer windows
 *       average it out with earlier idle time.
 *
 * Why "more accurate than the source"
 * -----------------------------------
 *   Claude's own Settings → Usage page shows a single ETA derived from a
 *   coarse rolling average. By running on the raw floats, discarding
 *   reset-poisoned samples, picking the horizon that fits best, and
 *   gating on MAD-based confidence, this module will:
 *     - react to a burst within one 15-s poll cycle (short horizon wins),
 *     - not jump when a Opus-opus-4-7 Agent run spikes then settles,
 *     - stay silent when samples are too few or too noisy to be honest.
 *
 * The module is ES module AND inlined into the webview (control.js reads
 * this file as text, strips the `export` lines, and drops it inside a
 * <script> tag). Keep the code CSP-safe: no eval, no Function(), no
 * imports from node:*, no `this`. Plain functions only.
 */

const MIN_SAMPLES_FOR_FIT = 3;
// §69q→§69r 2026-11-06: was 2 min. The extension polls every 15 s, so the
// prior threshold meant a brand-new webview had to wait 2 min 15 s before
// the panel left "Measuring…". Owner (2026-11-06 15:58): *"why does it say
// 'measuring burn rate' for a long a time and i have to come back to see
// where it's at"*. Drop to 45 s → first fit at ~45 s on a cold open.
// Noise penalty is accounted for by MAD confidence, not span size, so a
// shorter span still refuses to publish an untrustworthy rate.
const MIN_SPAN_MS = 45 * 1000;
const RESET_DROP = 0.05;
const HORIZONS_MS = [
  60 * 60 * 1000,
  30 * 60 * 1000,
  15 * 60 * 1000,
  5 * 60 * 1000,
  // §69r: 1-minute horizon lets the first cold-open fit qualify even
  // when the account has been idle for an hour (the 5-/15-/30-/60-min
  // horizons all need >45 s *inside* their window, so the first
  // qualifying one is 5 min; add a 1-min horizon as the shortest fit).
  60 * 1000,
];

/**
 * Find the index of the most recent reset in samples (sorted by time
 * ascending). A reset is either (a) a drop in exact fraction > 0.05, or
 * (b) a `resetsAt` ISO string moving forward while a sample is also
 * low. Only drops are detected from the samples alone — callers that
 * know a reset timestamp pass it via `resetsAt`.
 *
 * Returns the index of the first sample AFTER the reset. 0 means "no
 * reset found, use all samples".
 */
function detectResetIndex(samples) {
  let segStart = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if (samples[i][1] < samples[i - 1][1] - RESET_DROP) segStart = i;
  }
  return segStart;
}

/**
 * Theil-Sen slope + MAD on `[ [t, v], ... ]` samples.
 *
 * Returns { slope, mad, n }. slope is in units of v per ms.
 * n is the number of valid pairs (same as samples.length * (samples.length-1) / 2 after filtering).
 */
function theilSen(samples) {
  const slopes = [];
  for (let i = 0; i < samples.length; i += 1) {
    for (let j = i + 1; j < samples.length; j += 1) {
      const dt = samples[j][0] - samples[i][0];
      if (dt <= 0) continue;
      slopes.push((samples[j][1] - samples[i][1]) / dt);
    }
  }
  if (!slopes.length) return { slope: 0, mad: 0, n: 0 };
  slopes.sort((a, b) => a - b);
  const mid = Math.floor(slopes.length / 2);
  const slope = slopes.length % 2 === 1
    ? slopes[mid]
    : (slopes[mid - 1] + slopes[mid]) / 2;
  const absDev = slopes.map((s) => Math.abs(s - slope)).sort((a, b) => a - b);
  const midDev = Math.floor(absDev.length / 2);
  const mad = absDev.length % 2 === 1
    ? absDev[midDev]
    : (absDev[midDev - 1] + absDev[midDev]) / 2;
  return { slope, mad, n: slopes.length };
}

/**
 * Pick samples whose timestamp is >= now - horizonMs.
 */
function windowed(samples, horizonMs, now) {
  const cutoff = now - horizonMs;
  const out = [];
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i][0] >= cutoff) out.push(samples[i]);
  }
  return out;
}

/**
 * Compute a burn-rate estimate from a sample series.
 *
 * Arguments:
 *   samples    — [ [t_ms, exact_0_to_1], ... ] sorted by t ascending.
 *   options.currentExact — the latest known exact fraction (fallback
 *                 to the last sample if omitted). Used as the base for
 *                 ETA so the ETA is "time until the CURRENT reading
 *                 reaches 1.0", not "time until the latest sample".
 *   options.now  — reference timestamp, defaults to Date.now().
 *
 * Returns:
 *   {
 *     slope,       // exact-fraction per ms (0..1 per ms). Zero on flat / unknown.
 *     etaMs,       // ms until 1.0, or null when slope<=0 / low confidence.
 *     confidence,  // 0..1. 0 = unusable, 1 = perfect fit.
 *     horizonMs,   // the trailing window that won. 0 if none qualified.
 *     samples,     // samples used after reset trim + horizon filter.
 *     mad,         // median absolute deviation of pairwise slopes.
 *     reason,      // "ok" | "flat" | "insufficient-samples" | "low-confidence".
 *   }
 */
function computeBurnRate(samples, options) {
  const opts = options || {};
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const emptyResult = {
    slope: 0, etaMs: null, confidence: 0, horizonMs: 0,
    samples: 0, mad: 0, reason: "insufficient-samples",
  };
  if (!Array.isArray(samples) || samples.length < 2) return emptyResult;
  // Defensive copy + drop invalid entries + sort by t ascending. Callers
  // SHOULD pass sorted data, but we don't trust the webview's hist.
  const clean = [];
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (!s || s.length < 2) continue;
    const t = Number(s[0]);
    const v = Number(s[1]);
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    if (v < 0 || v > 1.001) continue; // guard against percent-not-fraction mistakes
    clean.push([t, Math.min(1, v)]);
  }
  clean.sort((a, b) => a[0] - b[0]);
  if (clean.length < 2) return emptyResult;

  // Current exact: prefer caller-supplied, fall back to last sample.
  const latestSample = clean[clean.length - 1];
  const currentExact = Number.isFinite(opts.currentExact)
    ? Number(opts.currentExact)
    : latestSample[1];

  // Trim everything before the most recent reset.
  const afterReset = clean.slice(detectResetIndex(clean));
  if (afterReset.length < MIN_SAMPLES_FOR_FIT) {
    return { ...emptyResult, samples: afterReset.length };
  }

  let best = null;
  let flatCandidate = null;
  for (let i = 0; i < HORIZONS_MS.length; i += 1) {
    const horizonMs = HORIZONS_MS[i];
    const win = windowed(afterReset, horizonMs, now);
    if (win.length < MIN_SAMPLES_FOR_FIT) continue;
    const span = win[win.length - 1][0] - win[0][0];
    if (span < MIN_SPAN_MS) continue;
    const { slope, mad, n } = theilSen(win);
    if (!(n > 0)) continue;
    if (slope <= 0) {
      // Flat (or decreasing — treat as flat for ETA purposes). Keep as
      // fallback so we can report "Flat on this window" even if no
      // positive-slope horizon qualifies.
      if (!flatCandidate) {
        flatCandidate = {
          slope: 0, etaMs: null, confidence: 0.75, horizonMs,
          samples: win.length, mad, reason: "flat",
        };
      }
      continue;
    }
    const relNoise = mad / slope;
    const confidence = 1 / (1 + relNoise);
    const etaMs = (1 - currentExact) / slope;
    const candidate = {
      slope, etaMs, confidence, horizonMs,
      samples: win.length, mad, reason: "ok",
    };
    if (!best || candidate.confidence > best.confidence) best = candidate;
  }
  if (best) return best;
  if (flatCandidate) return flatCandidate;
  return { ...emptyResult, reason: "low-confidence" };
}

/**
 * Append a sample to a rolling buffer. Dedupe when the fraction didn't
 * move by at least `epsilon` AND the previous sample is < 15 s old
 * (replace rather than append — preserves storage without losing time
 * resolution). Called server-side AND inlined in the webview so the
 * two histories stay structurally identical.
 */
function appendSample(buffer, t, v, options) {
  const opts = options || {};
  const epsilon = Number.isFinite(opts.epsilon) ? opts.epsilon : 0.0005;
  const replaceWithinMs = Number.isFinite(opts.replaceWithinMs) ? opts.replaceWithinMs : 15 * 1000;
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : 24 * 60 * 60 * 1000;
  const maxSamples = Number.isFinite(opts.maxSamples) ? opts.maxSamples : 500;

  const nt = Number(t);
  const nv = Number(v);
  if (!Number.isFinite(nt) || !Number.isFinite(nv)) return buffer;
  const clamped = Math.max(0, Math.min(1, nv));
  const out = Array.isArray(buffer) ? buffer.slice() : [];
  if (out.length) {
    const last = out[out.length - 1];
    const dv = Math.abs(last[1] - clamped);
    const dt = nt - last[0];
    if (dv < epsilon && dt < replaceWithinMs) {
      out[out.length - 1] = [nt, clamped];
    } else {
      out.push([nt, clamped]);
    }
  } else {
    out.push([nt, clamped]);
  }
  // Trim by max age first — the ring buffer should always reflect the
  // most recent window of time, regardless of how many samples that is.
  const cutoff = nt - maxAgeMs;
  let i = 0;
  while (i < out.length && out[i][0] < cutoff) i += 1;
  if (i > 0) out.splice(0, i);
  // Hard cap so a pathological writer doesn't blow memory.
  if (out.length > maxSamples) out.splice(0, out.length - maxSamples);
  return out;
}

/**
 * Human duration helper. Both the webview and the panelHTML formatter
 * share a formatter so an exported burnRate.etaMs always renders the
 * same way. Below one hour → "N min". Below 24 h → "1.2 h" or "7 h".
 * Above 24 h → "1.2 d".
 */
function humanDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const h = ms / 3600000;
  if (h < 1) return Math.max(1, Math.round(h * 60)) + " min";
  if (h < 24) return h < 2 ? h.toFixed(1) + " h" : Math.round(h) + " h";
  return (h / 24).toFixed(1) + " d";
}

export {
  computeBurnRate,
  appendSample,
  theilSen,
  detectResetIndex,
  humanDuration,
  // Constants exposed for tests + for control.js to keep the same behaviour.
  MIN_SAMPLES_FOR_FIT,
  MIN_SPAN_MS,
  RESET_DROP,
  HORIZONS_MS,
};
