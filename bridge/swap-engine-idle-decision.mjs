/**
 * Is the engine safe to replace right now?
 *
 * Pure, so `_proof_swap_engine_idle.mjs` drives every branch without a port,
 * a database or a kill. `_swap_engine_idle.mjs` supplies the evidence.
 *
 * The question is one thing: would stopping the engine cut work? Three
 * independent signals answer it, and the first one that is *known* decides:
 *
 *   1. The engine's own counter (`engine-state.provider_calls_in_flight`).
 *      Every RunInference invocation holds one while its provider stream
 *      lives, so a streaming reply, a tool-argument stream and a subagent
 *      call all count. This is the authority.
 *   2. The engine DB: a `llm_calls` row with status='running' that started
 *      inside `recentMs`. The row is written before the provider call and
 *      closed after it, so a live call is visible here even when the engine
 *      predates (1). Used only when (1) is unavailable — the build that
 *      shipped before this route.
 *   3. The provider host's `/health.busy`: a Claude turn mid-flight is a call
 *      the host sees. Always consulted; an open row outranks an idle engine.
 *
 * A log's mtime is NOT evidence: a reply streaming for minutes writes no line
 * until its next tool call, which is how the 2026-11-08 reload cut two chats.
 *
 * `unknown` is never idle. The 2026-11-18 incident: a DB reader that treated
 * "the query failed" as "known, no rows" made a real engine look idle, and the
 * swap stopped it while chats were running. Every unreadable signal must
 * answer `known: false`, and `known: false` everywhere means wait.
 */

export const DEFAULT_RECENT_MS = 120_000;

/**
 * @param {object} input
 * @param {{reachable: boolean, state: object|null}} input.engine
 *        reachable=false means the engine did not answer engine-state at all.
 * @param {{known: boolean, rows: object[]}|null} input.dbRunning
 *        running `llm_calls` rows, null when the DB could not be read.
 * @param {{known: boolean, busy: object[]}|null} input.host
 *        provider-host busy rows, null when the host did not answer.
 * @param {number} input.nowMs
 * @param {number} [input.recentMs]
 * @returns {{idle: boolean, reason: string}}
 */
export function idleDecision({
  engine,
  dbRunning = null,
  host = null,
  nowMs = Date.now(),
  recentMs = DEFAULT_RECENT_MS,
}) {
  const hostBusy = host && host.known ? host.busy.length : 0;
  if (hostBusy > 0) {
    return { idle: false, reason: `provider host has ${hostBusy} open turn(s)` };
  }
  if (engine && engine.reachable && engine.state) {
    const inFlight = Number(engine.state.provider_calls_in_flight);
    if (!Number.isFinite(inFlight)) {
      // A row without the counter is an old or broken route, not proof.
      return {
        idle: false,
        reason: "engine-state answered without a provider_calls_in_flight count",
      };
    }
    if (inFlight > 0) {
      return { idle: false, reason: `engine has ${inFlight} provider call(s) in flight` };
    }
    // No call in flight is not the same as no turn running: between two
    // provider calls a turn waits on Cursor's tools, and the engine counts
    // nothing. On 2026-11-21 23:59:54Z a swap killed a turn whose last call
    // had started 23 s earlier. Any call started in the last `recentMs`
    // means a turn may still be open.
    if (dbRunning && dbRunning.known === true) {
      const recent = dbRunning.rows.filter(
        (row) => nowMs - Number(row.created_at_ms || 0) <= recentMs,
      );
      if (recent.length > 0) {
        const newest = Math.max(...recent.map((row) => Number(row.created_at_ms || 0)));
        return {
          idle: false,
          reason: `a provider call started ${Math.round((nowMs - newest) / 1000)}s ago; a turn may be between calls`,
        };
      }
      return { idle: true, reason: "no provider call in flight and none started recently" };
    }
    return {
      idle: false,
      reason: "engine reports no call in flight, but the call table did not answer; a turn may be between calls",
    };
  }
  // The engine predates engine-state: fall back to the rows it writes.
  if (dbRunning && dbRunning.known === true) {
    const fresh = dbRunning.rows.filter(
      (row) => nowMs - Number(row.created_at_ms || 0) <= recentMs,
    );
    if (fresh.length > 0) {
      return {
        idle: false,
        reason: `${fresh.length} provider call(s) started in the last ${Math.round(recentMs / 1000)}s`,
      };
    }
    return {
      idle: true,
      reason: "no provider call started recently (engine predates engine-state)",
    };
  }
  return {
    idle: false,
    reason: "neither the engine nor its call table answered; the supervisor owns it",
  };
}

/**
 * One line for the log, so a wait can be read without guessing which signal
 * held it back.
 */
export function describeEvidence({ engine, dbRunning, host }) {
  const parts = [];
  if (engine && engine.reachable && engine.state) {
    parts.push(
      `engine in_flight=${engine.state.provider_calls_in_flight} ` +
        `sessions=${engine.state.open_sessions} pid=${engine.state.pid}`,
    );
  } else {
    parts.push("engine-state unreachable");
  }
  if (host && host.known) parts.push(`host busy=${host.busy.length}`);
  else parts.push("host health unknown");
  if (dbRunning && dbRunning.known) parts.push(`db running rows=${dbRunning.rows.length}`);
  else parts.push("db call table unreadable");
  return parts.join(", ");
}
