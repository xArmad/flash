/**
 * §77 2026-11-08 — when is the slot really idle?
 *
 * `_reload_slot_now.mjs` restarted the slot when `flash-slot.log` had been
 * quiet for 5 s and `/health` answered. On 2026-11-08 02:58:40Z that rule
 * fired while both open chats were mid-turn:
 *   - bb57397e had been streaming a reply since 02:57:56 (first-content);
 *     a stream writes no slot-log line until its next tool call or end;
 *   - 072f3003 was waiting on a Cursor tool call (the Bash that tailed the
 *     reload's own log), which also writes nothing while it waits.
 * Both chats came back with `stale-reopen` (the in-flight prompt had no end
 * mark, so the §75 reopen check could not keep the file) and were replayed
 * flat: 100 KB / 63 KB of stable context sent again, 8 images sent again,
 * the structured history gone. The log's mtime measures chatter, not work.
 *
 * The slot already knows whether a chat is mid-turn: `workerBusy` in
 * live-turn.mjs (turn open, compacting, reply socket live/pending, Cursor
 * tool outstanding) is what stops the idle reaper from killing a worker.
 * `/health.busy` now publishes that list for every provider, and this module
 * turns it into the reload decision. It is pure so a proof can drive every
 * branch without a slot or a port.
 *
 * Rules, in order:
 *   1. no health / not ok          -> wait (the slot is down or wedged; the
 *                                     supervisor owns that case)
 *   2. health.busy non-empty       -> wait, naming the chats; past `maxWaitMs`
 *                                     GIVE UP (`giveUp`): nothing is killed,
 *                                     the old code keeps running, the log and
 *                                     the ALERT file say which chats were
 *                                     mid-turn. §83 2026-11-09: until then the
 *                                     ceiling "proceeded anyway" with -Force
 *                                     and cut the chat; at 06:20:49Z it cut a
 *                                     chat in a tool loop (a tool call every
 *                                     20 s is never idle) and that chat redid
 *                                     a step. The owner's rule: a restart
 *                                     never cuts a chat mid-turn. A reload
 *                                     that cannot find an idle moment lands
 *                                     on the next launch; `flash.ps1
 *                                     restart-slot -Force` stays the manual
 *                                     override.
 *   3. health has no `busy` field  -> the running slot predates §77: fall back
 *                                     to the log-quiet rule (this is the case
 *                                     on the very first reload after this
 *                                     change ships)
 *   4. log quiet < idleWindowMs    -> wait (a 5 s debounce after the last turn
 *                                     so the ledger end mark and the engine's final
 *                                     session lines are on disk); past
 *                                     `maxWaitMs` give up the same way
 *   5. otherwise                   -> proceed
 */

/**
 * §77b: what `flash.ps1 restart-slot` said, as the reload script's next move.
 * The script's own idle check is one PowerShell start (0.7 s) before the kill;
 * flash.ps1 asks `/health.busy` again right before `Stop-Process` and exits
 * 76 instead of cutting a chat that started a turn in that gap. 75 is the
 * engine mutex held by another operation (`on`/`off`/`ensure`/watchdog).
 * Both mean "nothing was killed, wait and try again"; the ceiling in
 * `idleVerdict` ends the waiting by giving up (§83), never with -Force.
 */
export function restartOutcome(exitCode) {
  const code = Number(exitCode);
  if (code === 0) return { kind: "killed", retry: false, reason: "slot process stopped" };
  if (code === 76) return { kind: "mid-turn", retry: true, reason: "flash.ps1 refused: a chat started a turn before the kill" };
  if (code === 75) return { kind: "mutex-busy", retry: true, reason: "flash.ps1 refused: another engine operation holds the mutex" };
  if (code === 1) return { kind: "not-slot", retry: false, reason: "flash.ps1 refused: the port holder is not provider-host.mjs" };
  if (code === 3) return { kind: "nothing-listening", retry: false, reason: "flash.ps1: nothing was listening on the slot port" };
  return { kind: "unknown", retry: false, reason: `flash.ps1 exit=${exitCode}` };
}

/**
 * §98 2026-11-11: a row whose only reason is `turn-open` is a stale flag, not
 * a running turn: no reply socket, no tool wait. An aborted or duplicate
 * outcome can leave slot.turnOpen set, and then `/health.busy` never empties
 * and this reload waits forever (live 14:16Z: b545e507 blocked every restart
 * while `flash.ps1 restart-slot` answered "mid-turn"). A restart of that chat
 * cuts no output.
 */
export function isBareTurnOpen(row) {
  const reasons = Array.isArray(row?.reasons) ? row.reasons : [];
  return reasons.length > 0 && reasons.every((reason) => reason === "turn-open");
}

export function busyFromHealth(health) {
  if (!health || typeof health !== "object" || !Array.isArray(health.busy)) return { known: false, list: [] };
  return { known: true, list: health.busy.filter((row) => row && typeof row === "object" && !isBareTurnOpen(row)) };
}

/**
 * §99b 2026-11-11: an orphaned Cursor-tool wait. A parent Task wait is held by
 * the extension; when the subagent is stopped/reaped, the wait can stay open
 * with no reply socket and no log line (live 15:59Z: bb57397e held a Task wait
 * for children reaped at 15:59, blocking the reload for 6 h). A row with only
 * turn-open/cursor-tool and a log quiet longer than `staleToolMs` is that
 * shape; a running child has its own busy row.
 */
export function isStaleToolRow(row, quietForMs, staleToolMs, idleMs = NaN) {
  const reasons = Array.isArray(row?.reasons) ? row.reasons : [];
  if (!reasons.includes("cursor-tool")) return false;
  if (reasons.some((reason) => reason !== "turn-open" && reason !== "cursor-tool")) return false;

  // §99c: the row's OWN idle wins. The global log quiet is kept moving by any
  // other chat (live 16:25Z: this chat's tool calls kept it under 10 min while
  // bb57397e had been silent since 15:28), so an orphaned wait never aged.
  const idle = Number.isFinite(Number(idleMs)) ? Number(idleMs) : Number(quietForMs);
  return idle >= Number(staleToolMs);
}

export function describeBusy(list) {
  return (list || [])
    .map((row) => `${String(row.session || "?").slice(0, 12)}(${row.provider || "?"}: ${(row.reasons || []).join("+") || "busy"})`)
    .join(", ");
}

/**
 * @param {object} input
 * @param {object|null} input.health      parsed GET /health body (null when unreachable)
 * @param {number} input.quietForMs       ms since flash-slot.log last changed
 * @param {number} input.waitedMs         ms since the idle watch started
 * @param {number} input.idleWindowMs     required log-quiet span
 * @param {number} input.maxWaitMs        ceiling after which the reload gives up (nothing is killed)
 * @returns {{proceed: boolean, giveUp: boolean, reason: string, busy: object[], busyKnown: boolean}}
 */
export function idleVerdict({ health, quietForMs = 0, waitedMs = 0, idleWindowMs = 5_000, maxWaitMs = 6 * 60 * 60_000, staleToolMs = 10 * 60_000, rowIdleMs = () => NaN }) {
  if (!health || health.ok !== true) {
    return { proceed: false, giveUp: false, reason: "health not ok", busy: [], busyKnown: false };
  }
  const busy = busyFromHealth(health);
  // §99b: a parent's orphaned Task wait (no socket, no log line) must not
  // block forever; a running child has its own row.
  const blocking = busy.list.filter((row) => !isStaleToolRow(row, quietForMs, staleToolMs, rowIdleMs(row)));
  if (busy.known && blocking.length > 0) {
    if (waitedMs >= maxWaitMs) {
      return {
        proceed: false,
        giveUp: true,
        reason: `ceiling ${maxWaitMs}ms reached with ${blocking.length} chat(s) still mid-turn, NOT restarting: ${describeBusy(blocking)}`,
        busy: blocking,
        busyKnown: true,
      };
    }
    return { proceed: false, giveUp: false, reason: `mid-turn: ${describeBusy(blocking)}`, busy: blocking, busyKnown: true };
  }
  if (!(quietForMs >= idleWindowMs)) {
    if (waitedMs >= maxWaitMs) {
      return {
        proceed: false,
        giveUp: true,
        reason: `ceiling ${maxWaitMs}ms reached, log never quiet for ${idleWindowMs}ms (last change ${Math.round(quietForMs)}ms ago), NOT restarting`,
        busy: [],
        busyKnown: busy.known,
      };
    }
    return { proceed: false, giveUp: false, reason: `log quiet ${Math.round(quietForMs)}ms < ${idleWindowMs}ms`, busy: [], busyKnown: busy.known };
  }
  return {
    proceed: true,
    giveUp: false,
    reason: busy.known
      ? `no open turn + log quiet ${Math.round(quietForMs)}ms`
      : `log quiet ${Math.round(quietForMs)}ms (slot predates /health.busy; open turns unknown)`,
    busy: [],
    busyKnown: busy.known,
  };
}
