// Offline proof for bridge/supervisor-policy.mjs.
// Uses test port 18779 only. Never touches 8766, 54370, 8779, a slot, or a login file.
//
//   node bridge/_proof_supervisor_policy.mjs
import net from "node:net";
import {
  acquireSupervisorLock,
  engineRestartDecision,
  restartDelay,
  nextAttempt,
  FIRST_DELAY_MS,
  HANDOFF_WAIT_MS,
  MAX_DELAY_MS,
  STABLE_MS,
} from "./supervisor-policy.mjs";

const PORT = 18779;
let failed = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed += 1;
}

// 1. Backoff grows, caps, and resets after a stable run.
// Measured 2026-11-29 10:54Z: Cursor retries a dropped stream at +0.2 s and
// +4.4 s, then stops. The first restart is immediate so a crash after a stable
// run lands inside that window; repeated quick deaths still back off.
check("first restart is immediate", restartDelay(1) === 0, String(restartDelay(1)));
check("second restart is 2 s", restartDelay(2) === FIRST_DELAY_MS, String(restartDelay(2)));
check("third restart is 4 s", restartDelay(3) === 4000, String(restartDelay(3)));
check("delay caps at 60 s", restartDelay(50) === MAX_DELAY_MS, String(restartDelay(50)));
check("quick crash counts up", nextAttempt(3, 1000) === 4);
check("stable run resets the count", nextAttempt(7, STABLE_MS) === 1);
check("bad input is attempt 1 (immediate)", restartDelay(undefined) === 0);

// 2. First supervisor holds the lock; a second one sees it and must exit.
const first = await acquireSupervisorLock(PORT, 111);
check("first copy holds the lock", first.held === true);
const second = await acquireSupervisorLock(PORT, 222);
check("second copy is refused", second.held === false && second.other === 111, JSON.stringify(second));

// 3. After the first releases (or dies), the next copy gets the lock.
await first.release();
const third = await acquireSupervisorLock(PORT, 333);
check("lock is free after release", third.held === true);
await third.release();

// 4. A foreign program on the port never stops Flash from starting.
const foreign = net.createServer((socket) => socket.end("hello from something else\n"));
await new Promise((resolve) => foreign.listen(PORT, "127.0.0.1", resolve));
const blocked = await acquireSupervisorLock(PORT, 444, 800);
check("foreign holder is not treated as a supervisor", blocked.held === false && blocked.foreign === true, JSON.stringify(blocked));
await new Promise((resolve) => foreign.close(resolve));

// 5. A silent foreign holder (accepts, says nothing) is bounded by the timeout.
const silent = net.createServer(() => {});
await new Promise((resolve) => silent.listen(PORT, "127.0.0.1", resolve));
const started = Date.now();
const quiet = await acquireSupervisorLock(PORT, 555, 500);
const took = Date.now() - started;
check("silent holder resolves as foreign within the bound", quiet.foreign === true && took < 2000, `${took} ms`);
silent.close();

// 6. A swap's handoff decides the engine restart (2026-12-19 01:00:23Z: the
// supervisor spawned a second engine 133 ms after the stop, the two raced for
// :54370/:55613, the survivor ran on :60576 and the goal judge lost it).
const alive = (pid) => pid === 222;
const noHandoff = engineRestartDecision({ handoff: null, pidAlive: alive });
check("no handoff: the supervisor respawns", noHandoff.action === "spawn" && !noHandoff.gaveUpOnReservation, JSON.stringify(noHandoff));
const named = engineRestartDecision({ handoff: { pid: 222, reserved: false }, pidAlive: alive });
check("a named, live swap engine is adopted", named.action === "adopt" && named.pid === 222, JSON.stringify(named));
const reserved = engineRestartDecision({ handoff: { pid: 0, reserved: true }, pidAlive: alive, waitedMs: 133 });
check("a reserved restart waits instead of spawning a second engine", reserved.action === "wait", JSON.stringify(reserved));
const gaveUp = engineRestartDecision({ handoff: { pid: 0, reserved: true }, pidAlive: alive, waitedMs: HANDOFF_WAIT_MS });
check("a reservation that is never named stops blocking the respawn", gaveUp.action === "spawn" && gaveUp.gaveUpOnReservation, JSON.stringify(gaveUp));
const longWait = { pid: 0, reserved: true, by: 222, waitMs: 300_000 };
check("a swap that shrinks the database keeps the restart for longer", engineRestartDecision({ handoff: longWait, pidAlive: alive, waitedMs: 60_000 }).action === "wait");
check("but not for ever", engineRestartDecision({ handoff: longWait, pidAlive: alive, waitedMs: 300_000 }).action === "spawn");
check("and not once that swap is gone", engineRestartDecision({ handoff: { ...longWait, by: 999 }, pidAlive: alive, waitedMs: 100 }).action === "spawn");
const dead = engineRestartDecision({ handoff: { pid: 999, reserved: false }, pidAlive: alive });
check("a handoff naming a dead pid is not adopted", dead.action === "spawn", JSON.stringify(dead));

console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
