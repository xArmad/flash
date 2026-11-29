/**
 * Name the stall. The slot stopped answering `/health` three times on
 * 2026-10-27 while its listener stayed up; the supervisor had to kill it, and
 * nothing recorded what the process was doing because every in-process timer
 * was frozen too. This samples drift on a timer. When the loop is blocked for
 * longer than the threshold, the report names the phase the slot had reached,
 * so the next stall leaves evidence in `flash-slot.log` instead of a guess.
 *
 * The sampler costs one timer tick and no log line while the loop is healthy.
 * `now` and `everyMs` are injectable so the proof can drive it without sleeping
 * for the production threshold.
 */
export function startEventLoopWatch({
  everyMs = 250,
  thresholdMs = 2000,
  report,
  phase = () => "",
  now = () => Number(process.hrtime.bigint() / 1_000_000n),
} = {}) {
  let last = now();
  const timer = setInterval(() => {
    const at = now();
    // A healthy tick lands a little after `everyMs`. Anything above the
    // threshold beyond that is a blocked loop, not scheduling noise.
    const lag = at - last - everyMs;
    last = at;
    if (lag < thresholdMs) return;
    try {
      if (typeof report === "function") report({ lagMs: Math.round(lag), phase: String(phase() || "") });
    } catch {
      // a logger must never take the slot down
    }
  }, everyMs);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}
