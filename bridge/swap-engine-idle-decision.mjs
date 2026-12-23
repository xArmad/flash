/**
 * Is the engine safe to replace right now?
 *
 * Pure, so `_proof_swap_engine_idle.mjs` drives every branch without a port or
 * a kill. `_swap_engine_idle.mjs` supplies the evidence.
 *
 * Two signals, and both must agree:
 *
 *   1. The engine's own counter (`engine-state.provider_calls_in_flight`).
 *      Every RunInference invocation holds one while its provider stream lives,
 *      so a streaming reply, a tool-argument stream and a subagent call count.
 *   2. The provider host's `/health.busy`: a Claude or Gemini turn mid-flight.
 *
 * A log's mtime is NOT evidence: a reply streaming for minutes writes no line
 * until its next tool call, which is how the 2026-11-08 reload cut two chats.
 *
 * An engine that does not answer is never idle. On 2026-11-18 a fallback read
 * the call table instead, took "the query failed" for "no calls", and stopped
 * the live engine under running chats.
 *
 * A turn that sits between two provider calls is safe to swap under: measured
 * 2026-11-25 and 2026-11-29, Cursor sees the dropped stream within 16 ms and
 * resumes the conversation from its checkpoint on the new engine.
 */
export function idleDecision({ engine, host = null }) {
  const open = host?.known ? host.busy.length : 0;
  if (open > 0) return { idle: false, reason: `provider host has ${open} open turn(s)` };
  if (!engine?.reachable || !engine.state) {
    return { idle: false, reason: "the engine does not answer; the supervisor owns it" };
  }
  const inFlight = Number(engine.state.provider_calls_in_flight);
  if (!Number.isFinite(inFlight)) {
    return { idle: false, reason: "engine-state answered without a provider_calls_in_flight count" };
  }
  if (inFlight > 0) return { idle: false, reason: `engine has ${inFlight} provider call(s) in flight` };
  return { idle: true, reason: "engine reports no provider call in flight" };
}

/** One line for the log, so a wait can be read without guessing which signal held it back. */
export function describeEvidence({ engine, host }) {
  const state = engine?.reachable ? engine.state : null;
  return [
    state
      ? `engine in_flight=${state.provider_calls_in_flight} sessions=${state.open_sessions} pid=${state.pid}`
      : "engine-state unreachable",
    host?.known ? `host busy=${host.busy.length}` : "host health unknown",
  ].join(", ");
}
