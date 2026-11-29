// Offline proof for bridge/supervisor-policy.mjs.
// Uses test port 18779 only. Never touches 8766, 54370, 8779, a slot, or a login file.
//
//   node bridge/_proof_supervisor_policy.mjs
import net from "node:net";
import {
  acquireSupervisorLock,
  restartDelay,
  nextAttempt,
  FIRST_DELAY_MS,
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
check("first restart is 2 s", restartDelay(1) === FIRST_DELAY_MS, String(restartDelay(1)));
check("second restart is 4 s", restartDelay(2) === 4000, String(restartDelay(2)));
check("delay caps at 60 s", restartDelay(50) === MAX_DELAY_MS, String(restartDelay(50)));
check("quick crash counts up", nextAttempt(3, 1000) === 4);
check("stable run resets the count", nextAttempt(7, STABLE_MS) === 1);
check("bad input is attempt 1", restartDelay(undefined) === FIRST_DELAY_MS);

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

console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
