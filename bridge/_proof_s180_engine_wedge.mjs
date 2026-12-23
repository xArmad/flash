/**
 * @proof-kind offline
 * §180 — an engine process that is ALIVE but not SERVING must be restarted,
 * and the restart must actually happen.
 *
 * Measured on 2026-11-18: cursor-byok-desktop pid 69344 held :54370 and :55613
 * LISTENING, sat at 0% CPU for 5 s (32 threads), stopped writing its log and
 * stopped growing its WAL at 20:12:04Z. Every Cursor request hung, so the
 * models showed "reconnecting.." indefinitely. The supervisor watched only
 * `process.kill(pid, 0)`, which answers "alive", so it never respawned it; the
 * outage lasted until the process was killed by hand at 20:25:32Z.
 *
 * §180b (the wedge check itself): the engine must answer its own health route
 * on the ports the pid really listens on. A serving engine must never be
 * touched; one slow probe must not count as a wedge; a dead pid is left to the
 * liveness path.
 *
 * §180c (the hand-back): §180 stopped the wedged pid and forgot the respawn.
 * The watchdog set `stopped = true` before `stopEngine`, so every later tick
 * returned at the top, `isAlive()` was never read again, and `onDead` — the
 * supervisor's only respawn path — never ran. A wedged engine was killed and
 * Flash was left with NO engine: worse than the wedge, since the wedge still
 * completes a TCP handshake. The cases below drive that exact state and assert
 * the death is reported once, exactly once, and never while the supervisor is
 * shutting down or Flash is off.
 *
 * §180d (no synchronous child process): port discovery ran
 * `execSync("netstat ...")` inside the supervisor's 5 s tick. The last case
 * instruments `node:child_process` and drives the real probe path, so the
 * proof fails on the old code because the old code really did spawn a
 * synchronous child — no source regex.
 */
import assert from "node:assert/strict";
import cp from "node:child_process";
import http from "node:http";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import {
  createEnginePorts,
  listListeningPorts,
  parseListeningPorts,
  probeEngineHealth,
  probeEnginePid,
  runNetstat,
  startEngineWatchdog,
} from "./engine-health.mjs";

let passed = 0;
const check = async (name, run) => {
  try { await run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} — ${error?.message || error}`); process.exitCode = 1; }
};

/** An engine that accepts the socket and never answers: the 11-18 state. */
function wedgedServer() {
  const sockets = new Set();
  const server = http.createServer(() => { /* accept, never respond */ });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

/** A healthy engine: 204 from its own liveness route (what 55613 answers). */
function servingServer(status = 204) {
  const server = http.createServer((request, response) => {
    if (request.url === "/__byok-api__/healthz") {
      response.writeHead(status);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({
      port: server.address().port,
      close: () => new Promise((done) => server.close(() => done())),
    }));
  });
}

/** A port nothing listens on. */
function deadPort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

await check("a serving engine is healthy", async () => {
  const engine = await servingServer(204);
  try {
    assert.equal(await probeEngineHealth(400, engine.port), true);
  } finally { await engine.close(); }
});

await check("a wedged engine (accepts, never answers) is not healthy", async () => {
  const engine = await wedgedServer();
  try {
    const started = Date.now();
    assert.equal(await probeEngineHealth(200, engine.port), false);
    // Bounded: the probe settles on its own timeout, it cannot hang the tick.
    assert.ok(Date.now() - started < 3000, "probe must settle within its timeout");
  } finally { await engine.close(); }
});

await check("a process that is gone is not healthy", async () => {
  const port = await deadPort();
  assert.equal(await probeEngineHealth(400, port), false);
});

// §180b: the engine binds a persisted port that falls back to an ephemeral one
// (app.rs bind_service_listener), so the watchdog reads the pid's own ports
// instead of trusting one number. Following a stale number would restart a
// healthy engine in a loop — worse than the outage being fixed.
await check("the pid is probed on the ports it really listens on", async () => {
  const engine = await servingServer(204);
  const quiet = await deadPort();
  try {
    const ports = [quiet, engine.port];
    assert.equal(await probeEnginePid(4242, { timeoutMs: 300, listPorts: async () => ports }), true);
    assert.equal(await probeEnginePid(4242, { timeoutMs: 300, listPorts: async () => [quiet] }), false);
  } finally { await engine.close(); }
});

await check("the netstat parser reads only the engine's own listening ports", async () => {
  // Recorded shape, including another pid's listener and a non-listening row,
  // which must not be mistaken for the engine.
  const table = [
    "  TCP    127.0.0.1:54370        0.0.0.0:0              LISTENING       21180",
    "  TCP    127.0.0.1:55613        0.0.0.0:0              LISTENING       21180",
    "  TCP    127.0.0.1:8766         0.0.0.0:0              LISTENING       95532",
    "  TCP    127.0.0.1:54370        127.0.0.1:58856        CLOSE_WAIT      21180",
    "  TCP    127.0.0.1:59999        0.0.0.0:0              LISTENING       95532",
  ].join("\r\n");
  assert.deepEqual(parseListeningPorts(table, 21180), [54370, 55613]);
  assert.deepEqual(parseListeningPorts(table, 95532), [8766, 59999]);
  assert.deepEqual(parseListeningPorts(table, 4242), []);
  const run = () => table;
  assert.deepEqual(await listListeningPorts(21180, { run }), [54370, 55613]);
  // A netstat that fails is an empty answer, not a verdict.
  assert.deepEqual(await listListeningPorts(21180, { run: () => { throw new Error("spawn failed"); } }), []);
  assert.deepEqual(await listListeningPorts(21180, { run: async () => { throw new Error("spawn failed"); } }), []);
});

// Windows translates netstat's state column. With only the English word known,
// a healthy engine had no ports at all, was probed on a port it never bound,
// and was stopped again and again.
await check("a translated netstat still finds the engine's ports", async () => {
  const table = [
    "  TCP    127.0.0.1:54370        0.0.0.0:0              ABH\u00d6REN         21180",
    "  TCP    [::1]:56374            [::]:0                 ABH\ufffdREN         21180",
    "  TCP    127.0.0.1:54370        127.0.0.1:58856        HERGESTELLT     21180",
  ].join("\r\n");
  assert.deepEqual(parseListeningPorts(table, 21180), [54370, 56374]);
});

await check("with no port list, the port the engine recorded is asked", async () => {
  const engine = await servingServer(204);
  const saved = process.env.FLASH_SERVICE_PORT;
  process.env.FLASH_SERVICE_PORT = String(engine.port);
  try {
    assert.equal(await probeEnginePid(4242, { timeoutMs: 300, listPorts: async () => [] }), true);
  } finally {
    if (saved === undefined) delete process.env.FLASH_SERVICE_PORT; else process.env.FLASH_SERVICE_PORT = saved;
    await engine.close();
  }
});

await check("a failing port discovery never calls a healthy engine dead", async () => {
  const engine = await servingServer(204);
  try {
    const listPorts = () => { throw new Error("netstat unavailable"); };
    assert.equal(
      await probeEnginePid(4242, { timeoutMs: 300, listPorts, fallbackPort: engine.port }),
      true,
      "no discovery means fall back to the configured port, not to a verdict",
    );
    assert.equal(
      await probeEnginePid(4242, { timeoutMs: 300, listPorts: async () => [], fallbackPort: engine.port }),
      true,
      "an empty port list is not evidence of a wedge",
    );
  } finally { await engine.close(); }
});

// §180d: one netstat at adoption, then none while the engine serves, and one
// re-read (never more than one per failure) when a probe fails. The old code
// ran netstat on every probe by construction, so the `reads` counts below
// cannot pass on it.
await check("a serving engine costs one port read, not one per probe", async () => {
  let reads = 0;
  const ports = createEnginePorts({
    list: async () => { reads += 1; return [55613]; },
    minRefreshMs: 0,
  });
  await ports.get(4242);
  await ports.get(4242);
  await ports.get(4242);
  assert.equal(reads, 1, "the probe tick must reuse the cached list");
  assert.equal(reads, ports.reads());
  // A failed probe asks for a refresh; that is the only moment it is re-read.
  await ports.get(4242, { refresh: true });
  assert.equal(reads, 2, "a refresh is one read");
  assert.deepEqual(ports.known(), [55613]);
});

await check("the cached port list falls back to the last known list", async () => {
  let next = [55613];
  const ports = createEnginePorts({ list: async () => next, minRefreshMs: 0 });
  assert.deepEqual(await ports.get(4242), [55613]);
  next = [];
  assert.deepEqual(await ports.get(4242, { refresh: true }), [55613], "an empty answer is not the truth");
  next = [54370, 55613];
  assert.deepEqual(await ports.get(4242, { refresh: true }), [54370, 55613], "a real answer is adopted");
  ports.forget();
  assert.deepEqual(ports.known(), []);
});

/** Drive the watchdog directly: no timers, so the counts are exact. */
function watchdogRun({ alive, answers, failuresBeforeStop = 3, shouldRun = () => true, stopTimeoutMs = 15000, stopWaitMs = 0, graceMs = 0 }) {
  const calls = { probes: 0, confirmations: 0, kills: 0, forced: 0, deaths: 0, logs: [] };
  const engine = { alive };
  const watchdog = startEngineWatchdog({
    pid: 4242,
    isAlive: () => engine.alive,
    probe: async ({ confirm } = {}) => {
      calls.probes += 1;
      if (confirm) calls.confirmations += 1;
      return answers(calls, confirm);
    },
    stopEngine: (pid) => {
      assert.equal(pid, 4242);
      calls.kills += 1;
      engine.alive = false;
    },
    forceStopEngine: (pid, options) => {
      assert.equal(pid, 4242);
      assert.equal(options?.force, true);
      calls.forced += 1;
      engine.alive = false;
    },
    onDead: () => { calls.deaths += 1; },
    shouldRun,
    log: (line) => calls.logs.push(line),
    failuresBeforeStop,
    stopTimeoutMs,
    stopWaitMs,
    graceMs,
    autostart: false,
  });
  return { calls, engine, watchdog };
}

await check("alive but never serving: stopped once, after a bounded count", async () => {
  const { calls, watchdog } = watchdogRun({ alive: true, answers: () => false });
  for (let i = 0; i < 6; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 1, "the wedged engine must be stopped exactly once");
  // 3 quick probes, then one longer confirmation before acting.
  assert.equal(calls.probes, 4);
  assert.equal(calls.confirmations, 1, "exactly one long confirmation ran");
  assert.ok(
    calls.logs.some((line) => line.includes("did not answer") && line.includes("/3")),
    "the reason and the count are logged",
  );
});

// §180c.1 — the bug: the wedge stop was the end of the story. The engine is
// "stopped" (isAlive false after the kill) but nothing reported the death, and
// `onDead` is the supervisor's only respawn path, so Flash kept no engine.
await check("§180c a stopped wedged engine is reported dead exactly once", async () => {
  const { calls, engine, watchdog } = watchdogRun({ alive: true, answers: () => false });
  for (let i = 0; i < 10; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 1, "one stop, never a loop");
  assert.equal(engine.alive, false);
  assert.equal(calls.deaths, 1, "the death must reach onDead (the respawn) exactly once");
  assert.ok(
    calls.logs.some((line) => /gone .*after the wedge stop/.test(line)),
    "the log says the stop was followed by the death, so a respawn is explained",
  );
  assert.equal(watchdog.state().stopRequested, true);
  assert.equal(watchdog.state().reportedDead, true);
});

// A kill that does not take within the wait must not leave Flash blind either:
// one escalation, an ALERT, then watch only. The old code never looked again.
await check("§180c a stop that does not kill escalates once and alerts", async () => {
  const calls = { probes: 0, kills: 0, forced: 0, deaths: 0, logs: [] };
  const engine = { alive: true };
  const watchdog = startEngineWatchdog({
    pid: 4242,
    isAlive: () => engine.alive,
    probe: async () => false,
    // The plain kill "succeeds" but the process stays: the state that left
    // 41368 with no engine and no second attempt.
    stopEngine: () => { calls.kills += 1; },
    forceStopEngine: () => { calls.forced += 1; engine.alive = false; },
    onDead: () => { calls.deaths += 1; },
    log: (line) => calls.logs.push(line),
    stopTimeoutMs: 0,
    stopWaitMs: 0,
    autostart: false,
  });
  for (let i = 0; i < 12; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 1, "the plain stop happens once");
  assert.equal(calls.forced, 1, "a survivor gets exactly one forced stop");
  assert.ok(
    calls.logs.some((line) => line.startsWith("ALERT") && line.includes("still alive")),
    "the escalation is an ALERT line",
  );
  assert.equal(calls.deaths, 1, "the forced stop's death is reported once");
  assert.equal(watchdog.state().escalated, true);
});

// A pid that survives BOTH attempts must never be respawned beside: two
// engines on one DB is the worse failure, and a kill loop is the second.
await check("§180c an engine that survives both stops is watched, not killed again", async () => {
  const calls = { probes: 0, kills: 0, forced: 0, deaths: 0, logs: [] };
  const engine = { alive: true };
  const watchdog = startEngineWatchdog({
    pid: 4242,
    isAlive: () => engine.alive,
    probe: async () => { calls.probes += 1; return false; },
    stopEngine: () => { calls.kills += 1; },
    forceStopEngine: () => { calls.forced += 1; },
    onDead: () => { calls.deaths += 1; },
    log: (line) => calls.logs.push(line),
    stopTimeoutMs: 0,
    stopWaitMs: 0,
    autostart: false,
  });
  for (let i = 0; i < 30; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 1, "no repeated plain stops");
  assert.equal(calls.forced, 1, "no repeated forced stops");
  assert.equal(calls.probes, 4, "no probes are spent on a pid we cannot stop");
  assert.equal(calls.deaths, 0, "a live pid is never reported dead");
  assert.ok(
    calls.logs.some((line) => line.startsWith("ALERT") && line.includes("survived the forced stop")),
    "the give-up is an ALERT, not silence",
  );
  assert.equal(watchdog.state().gaveUp, true);
});

// The supervisor is shutting down (or Flash is off): the stop may still be
// asked for, but nothing respawns. This is the "cannot fight a shutdown" half.
await check("§180c no respawn while the supervisor is stopping or Flash is off", async () => {
  let allowed = true;
  const { calls, engine, watchdog } = watchdogRun({
    alive: true,
    answers: () => false,
    shouldRun: () => allowed,
  });
  for (let i = 0; i < 3; i += 1) await watchdog.tick(); // wedge confirmed, the stop is asked for
  assert.equal(calls.kills, 1);
  allowed = false; // shutdown / Flash off begins before the death is observed
  engine.alive = false;
  for (let i = 0; i < 4; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.deaths, 0, "a supervisor on its way out must not respawn an engine");
  assert.equal(calls.probes, 4, "and asks the engine nothing more");
});

await check("a confirming answer cancels the restart", async () => {
  const { calls, watchdog } = watchdogRun({
    alive: true,
    // Fast probes time out, the confirmation answers: a busy engine, not a wedged one.
    answers: (state, confirm) => Boolean(confirm),
  });
  for (let i = 0; i < 5; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 0, "an engine that still answers must not be cut");
  assert.ok(calls.confirmations >= 1, "the longer confirmation was spent before deciding");
  assert.ok(calls.probes >= 4, "three quick probes and the confirmation ran");
  assert.equal(calls.deaths, 0);
});

await check("a serving engine is never stopped", async () => {
  const { calls, watchdog } = watchdogRun({ alive: true, answers: () => true });
  for (let i = 0; i < 5; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 0);
  assert.equal(calls.logs.filter((line) => line.startsWith("engine")).length, 0);
});

// §180c.5 — the grace the fixed respawn now needs. A freshly spawned engine
// spends ~20 s reopening a multi-GB DB; three 1.5 s probes plus the 6 s
// confirmation is the same order, so without a startup window the new respawn
// would turn one slow boot into a restart loop (the §58c failure, back again).
await check("§180c a just-spawned engine gets a startup grace", async () => {
  const { calls, engine, watchdog } = watchdogRun({ alive: true, answers: () => false, graceMs: 60_000 });
  for (let i = 0; i < 6; i += 1) await watchdog.tick();
  assert.equal(calls.probes, 0, "no probe is spent on an engine that is still starting");
  assert.equal(calls.kills, 0, "and it is never cut for it");
  engine.alive = false;
  await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.deaths, 1, "but a death inside the grace is reported at once");
});

await check("one slow probe is not a wedge", async () => {
  let probes = 0;
  const { calls, watchdog } = watchdogRun({
    alive: true,
    answers: () => { probes += 1; return probes === 1 ? false : true; },
  });
  await watchdog.tick(); // one failure
  await watchdog.tick(); // recovered
  await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 0);
  assert.ok(calls.logs.some((line) => line.includes("serving again")), "recovery is logged");
});

await check("a dead engine is left to the liveness/respawn path", async () => {
  const { calls, engine, watchdog } = watchdogRun({ alive: true, answers: () => true });
  engine.alive = false;
  for (let i = 0; i < 3; i += 1) await watchdog.tick();
  watchdog.stop();
  assert.equal(calls.kills, 0, "the watchdog does not kill what is already gone");
  assert.equal(calls.deaths, 1, "onDead fires once so the supervisor respawns it");
  assert.equal(calls.probes, 0, "no probe is spent on a dead pid");
});

// §180d, driven: the REAL probe path must spawn no synchronous child. Before
// the fix this failed with syncCalls > 0 on the same assertions, because the
// old code ran `execSync("netstat ...")` on every probe.
await check("§180d the probe path spawns no synchronous child process", async () => {
  let syncCalls = 0;
  let asyncCalls = 0;
  const realExecSync = cp.execSync;
  const realExecFile = cp.execFile;
  cp.execSync = (...args) => { syncCalls += 1; return realExecSync(...args); };
  cp.execFile = (...args) => { asyncCalls += 1; return realExecFile(...args); };
  syncBuiltinESMExports();
  const engine = await servingServer(204);
  try {
    // The measured shape: a real discovery through the async spawner, then
    // cached ticks. The discovery answer is the engine's own port, so the
    // cache is the thing under test.
    const ports = createEnginePorts({
      list: async (pid) => listListeningPorts(pid, { run: () => `  TCP    127.0.0.1:${engine.port}        0.0.0.0:0              LISTENING       4242\r\n` }),
      minRefreshMs: 0,
    });
    assert.equal(await probeEnginePid(4242, { timeoutMs: 300, listPorts: (p, o) => ports.get(p, o), fallbackPort: engine.port }), true);
    assert.equal(await probeEnginePid(4242, { timeoutMs: 300, listPorts: (p, o) => ports.get(p, o), fallbackPort: engine.port }), true);
    assert.equal(syncCalls, 0, "a synchronous child process blocks the supervisor's event loop (AGENTS.md §74b/§74d)");
    assert.equal(asyncCalls, 0, "the injected discovery stands in for netstat here");
    // And the real discovery itself is asynchronous: it reaches execFile, never execSync.
    const real = await listListeningPorts(4242);
    assert.ok(Array.isArray(real), "the real discovery answers with a list");
    assert.equal(syncCalls, 0, "listListeningPorts must not call execSync");
    assert.equal(asyncCalls, 1, "it must call execFile exactly once");
  } finally {
    cp.execSync = realExecSync;
    cp.execFile = realExecFile;
    syncBuiltinESMExports();
    await engine.close();
  }
});

// §180d: a child that never calls back must not strand the probe, or the
// supervisor's recovery is disabled by the very call meant to enable it.
await check("§180d netstat settles on its own deadline", async () => {
  const started = Date.now();
  const text = await runNetstat({ timeoutMs: 50, exec: () => { /* never calls back */ } });
  assert.equal(text, "");
  assert.ok(Date.now() - started < 2000, "the deadline must fire without the child");
  const answered = await runNetstat({ timeoutMs: 50, exec: (file, args, options, done) => { done(null, "table"); } });
  assert.equal(answered, "table");
});

console.log(passed ? `\n${passed} checks passed` : "");
