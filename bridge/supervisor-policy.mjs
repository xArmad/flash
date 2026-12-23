// Restart and singleton rules for flash-supervisor.mjs, kept apart so
// _proof_supervisor_policy.mjs can test them without starting a slot.
//
// Owner 2026-10-28: if Flash breaks there is no other way to repair it, so the
// supervisor must never fight a second copy of itself and must never spin.
//
// Singleton: `flash.ps1 ensure` starts a new supervisor whenever the slot is
// unhealthy, even while the old supervisor is still alive (flash.ps1 line 394).
// The second copy then fought for 8766/54370 and restarted its children every
// 2 s forever. A supervisor now holds a loopback port as its lock; the OS frees
// it when the process dies, so a crashed supervisor never leaves a stale lock.
// The lock may never stop Flash from starting: a port held by something that
// is not a Flash supervisor is logged and ignored.
import net from "node:net";

export const LOCK_PORT = Number(process.env.FLASH_SUPERVISOR_LOCK_PORT || 8779);
const BANNER = "flash-supervisor";

// Child restarts: the first one is immediate, then 2 s, 4 s, 8 s ... capped at
// 60 s. A child that stayed up for STABLE_MS resets the count, so one crash
// after a long healthy run comes back at once. Measured 2026-11-29 10:54Z:
// Cursor retries a dropped stream at +0.2 s and +4.4 s and then stops ("Agent
// stopped retrying"), so the old 2 s first delay plus the watch's detection
// put every crash recovery outside that window. Repeated quick deaths still
// back off, so a crash loop is damped.
export const FIRST_DELAY_MS = 2000;
export const MAX_DELAY_MS = 60000;
export const STABLE_MS = 60000;

export function restartDelay(attempt) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  if (n === 1) return 0;
  return Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** Math.min(n - 2, 16));
}

/** Next attempt number after a child exits having run for `uptimeMs`. */
export function nextAttempt(previous, uptimeMs) {
  if (Number(uptimeMs) >= STABLE_MS) return 1;
  return (Number(previous) || 0) + 1;
}

/**
 * How long a reserved engine restart waits for the swap to name its engine.
 * The swap starts it ~200 ms after the stop; past this the supervisor
 * respawns as it always did. A swap that shrinks the database keeps the engine
 * stopped for about a minute, so it names its own limit (`waitMs`) and itself
 * (`by`): once that process is gone, nobody is left to wait for.
 */
export const HANDOFF_WAIT_MS = 5000;

/**
 * What the supervisor does when its engine has died, given the swap's handoff
 * file (`handoff`: null, `{pid}` or `{reserved: true}`) and how long it has
 * already waited on a reservation.
 *
 *   adopt   the swap started this engine; watch it, spawn nothing
 *   wait    the swap reserved the restart before stopping the old engine and
 *           has not named the new one yet; ask again shortly
 *   spawn   no swap owns this restart (or it never named its engine in time)
 *
 * Measured 2026-12-19 01:00:23Z: the supervisor saw the death 133 ms after the
 * stop, before the swap named its engine (180 ms), and spawned a second one.
 * Both raced for :54370/:55613; the survivor fell back to :60576 and every
 * caller of :55613, the goal judge first, lost the engine.
 */
export function engineRestartDecision({ handoff, pidAlive, waitedMs = 0 }) {
  if (handoff?.pid && pidAlive(handoff.pid)) return { action: "adopt", pid: handoff.pid };
  const swapGone = Boolean(handoff?.by) && !pidAlive(handoff.by);
  if (handoff?.reserved && !swapGone && waitedMs < (handoff.waitMs || HANDOFF_WAIT_MS)) return { action: "wait" };
  return { action: "spawn", gaveUpOnReservation: Boolean(handoff?.reserved) };
}

function probeHolder(port, timeoutMs) {
  return new Promise((resolve) => {
    let text = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    const socket = net.connect({ host: "127.0.0.1", port }, () => {});
    socket.setTimeout(timeoutMs, () => finish({ ours: false }));
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const match = text.match(new RegExp(`^${BANNER} (\\d+)`));
      if (match) finish({ ours: true, pid: Number(match[1]) });
      else if (text.length > 64) finish({ ours: false });
    });
    socket.on("error", () => finish({ ours: false }));
    socket.on("close", () => finish({ ours: false }));
  });
}

/**
 * Resolves to one of:
 *   { held: true, release }            this process owns the lock
 *   { held: false, other: pid }         another live Flash supervisor owns it; exit
 *   { held: false, foreign: true }      the port is used by something else; run anyway
 */
export function acquireSupervisorLock(port = LOCK_PORT, pid = process.pid, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.end(`${BANNER} ${pid}\n`);
    });
    server.once("error", async (error) => {
      if (error?.code !== "EADDRINUSE") {
        resolve({ held: false, foreign: true, error: String(error?.message || error) });
        return;
      }
      const holder = await probeHolder(port, timeoutMs);
      if (holder.ours) resolve({ held: false, other: holder.pid });
      else resolve({ held: false, foreign: true });
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.unref();
      resolve({
        held: true,
        release: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
