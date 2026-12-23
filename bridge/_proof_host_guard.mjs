/**
 * @proof-kind offline
 *
 * When does the supervisor restart the provider host? Drives the real guard
 * (slot-health.mjs createHostGuard) with fake answers and a fake clock.
 *
 *   H1 a host that is still starting is left alone, up to a limit
 *      (2026-12-22: seven hosts were killed ~30 s after they started, each
 *      before it had opened its port)
 *   H2 one dead transport never cuts a chat on another one
 *   H3 a turn stuck on the dead transport itself does not block the restart
 *      (2026-11-18: Claude was dead for two hours behind a healthy host)
 *   H4 a host that stops answering is restarted, a slow one is not
 */
import assert from "node:assert/strict";
import { createHostGuard } from "./slot-health.mjs";

let failed = 0;
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}

const TICK_MS = 5000;
function drive() {
  const world = { now: 0, health: null, dead: [], confirms: null, restarts: 0 };
  const guard = createHostGuard({
    now: () => world.now,
    read: async (timeoutMs) => (timeoutMs > 5000 && world.confirms !== null ? world.confirms : world.health),
    findDead: async () => world.dead,
    restart: () => { world.restarts += 1; },
  });
  world.guard = guard;
  world.ticks = async (count) => {
    for (let i = 0; i < count; i += 1) { world.now += TICK_MS; await guard.check(); }
  };
  return world;
}
const google = { provider: "google", kind: "google-antigravity", port: 8772, reason: "not-listening" };
const claude = { provider: "anthropic", kind: "claude-desktop", port: 8771, reason: "no-answer" };

await check("H1 a host that is still starting is left alone, up to a limit", async () => {
  const world = drive();
  world.guard.started();
  await world.ticks(20);
  assert.equal(world.restarts, 0, "killed while it was still starting (100 s)");
  await world.ticks(8);
  assert.equal(world.restarts, 1, "a host that never starts must be replaced in the end");
});

await check("H2 one dead transport never cuts a chat on another one", async () => {
  const world = drive();
  world.guard.started();
  world.health = { busy: [{ session: "a", provider: "anthropic", reasons: ["reply-socket"] }] };
  world.dead = [google];
  await world.ticks(30);
  assert.equal(world.restarts, 0, "a live Claude reply was cut because Gemini was down");
  world.health = { busy: [] };
  await world.ticks(1);
  assert.equal(world.restarts, 1, "with no chat running, the dead transport must be repaired");
});

await check("H3 a turn stuck on the dead transport does not block the restart", async () => {
  const world = drive();
  world.guard.started();
  world.health = { busy: [{ session: "a", provider: "anthropic", reasons: ["reply-socket"] }] };
  world.dead = [claude];
  await world.ticks(3);
  assert.equal(world.restarts, 1);
});

await check("H4 a host that stops answering is restarted, a slow one is not", async () => {
  const world = drive();
  world.guard.started({ serving: true });
  await world.ticks(2);
  assert.equal(world.restarts, 0, "two failures are not enough");
  world.confirms = { busy: [] };
  await world.ticks(1);
  assert.equal(world.restarts, 0, "it answered the longer confirmation");
  world.confirms = null;
  await world.ticks(3);
  assert.equal(world.restarts, 1);
  world.health = { busy: [] };
  await world.ticks(10);
  assert.equal(world.restarts, 1, "a healthy host is never touched");
});

console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
