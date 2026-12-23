/**
 * @proof-kind offline
 *
 * The idle-gated engine swap (_swap_engine_idle.mjs runSwap), driven against an
 * in-memory disk, engine and clock. No real process, file or port can be
 * reached from here: on 2026-11-18 an earlier version of this proof stopped the
 * live engine twice.
 *
 * The fake disk behaves like Windows: a running program's file can be renamed
 * aside, but nothing can be renamed over it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runSwap } from "./_swap_engine_idle.mjs";
import { mayStop, pidAlive } from "./pid-alive.mjs";
import { idleDecision } from "./swap-engine-idle-decision.mjs";

const HERE = import.meta.dirname;
let failed = 0;
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}

const paths = { vendor: "live", staged: "live.new", previous: "live.previous", failed: "live.failed", built: "built" };

function machine({ broken = [], shrink = null, bySupervisor = false } = {}) {
  const files = new Map([["live", "MZ old"], ["built", "MZ new"]]);
  const m = {
    files, events: [], alerts: [], now: 0, calls: 0, turns: [],
    engine: { pid: 100, file: "live", bytes: "MZ old" },
    deaf: false, mayStop: true, stoppable: true, startable: true, onSleep: null, onHash: null,
  };
  let nextPid = 200;
  const refuse = (code, file) => { throw Object.assign(new Error(`${code}: ${file}`), { code }); };
  m.start = () => {
    m.engine = { pid: nextPid, file: "live", bytes: files.get("live") };
    nextPid += 1;
    return m.engine.pid;
  };
  const read = (file) => (files.has(file) ? files.get(file) : refuse("ENOENT", file));
  m.swap = () => runSwap({
    paths,
    engineState: async () => (m.engine && !m.deaf && !broken.includes(m.engine.bytes)
      ? { reachable: true, state: { pid: m.engine.pid, provider_calls_in_flight: m.calls, open_sessions: 0 } }
      : { reachable: false, state: null }),
    hostBusy: async () => ({ known: true, busy: m.turns }),
    mayStop: () => m.mayStop,
    stopEngine: async (pid) => {
      if (!m.mayStop) refuse("EPERM", `kill ${pid}`);
      m.events.push(`stop ${pid}`);
      if (m.stoppable && m.engine?.pid === pid) m.engine = null;
    },
    pidAlive: (pid) => Boolean(pid) && m.engine?.pid === pid,
    clock: () => m.now,
    sleep: async (ms) => { m.now += ms; m.onSleep?.(); },
    log: () => {},
    alert: (line) => m.alerts.push(line),
    fs: {
      exists: (file) => files.has(file),
      copy: (from, to) => files.set(to, read(from)),
      rename: (from, to) => {
        const bytes = read(from);
        if (m.engine?.file === to) refuse("EPERM", to);
        files.set(to, bytes);
        files.delete(from);
        if (m.engine?.file === from) m.engine.file = to;
      },
      remove: (file) => files.delete(file),
      hash: (file) => { m.onHash?.(file); return read(file); },
      isExecutable: (file) => read(file).startsWith("MZ"),
    },
    config: {
      graceMs: 0, idleWindowMs: 2000, maxWaitMs: 20_000, pollMs: 1000, respawnTimeoutMs: 5000,
      ...(shrink && {
        whileStopped: async () => {
          assert.equal(m.engine, null, "the database was touched under a running engine");
          m.events.push("shrink");
          return shrink();
        },
        undoWhileStopped: async () => { m.events.push("undo shrink"); },
        afterServing: async () => { m.events.push("drop original"); },
      }),
      startEngine: bySupervisor ? null : async () => {
        if (!m.startable) throw new Error("spawn failed");
        const pid = m.start();
        m.events.push(`start ${pid}`);
        return pid;
      },
      reserveHandoff: () => m.events.push("reserve"),
      writeHandoff: (pid) => m.events.push(`handoff ${pid}`),
      clearHandoff: () => m.events.push("clear"),
    },
  });
  return m;
}
const untouched = (m) => {
  assert.deepEqual(m.events, []);
  assert.equal(m.files.get(m.engine.file), "MZ old");
  assert.equal(m.engine.pid, 100);
};

await check("S1 only an engine that says it has no call, with no open turn, is idle", () => {
  const engine = (state) => ({ reachable: true, state });
  const idle = (input) => idleDecision(input).idle;
  assert.equal(idle({ engine: engine({ provider_calls_in_flight: 0 }) }), true);
  assert.equal(idle({ engine: engine({ provider_calls_in_flight: 2 }) }), false);
  assert.equal(idle({ engine: engine({}) }), false, "no count is not proof");
  assert.equal(idle({ engine: { reachable: false, state: null } }), false, "no answer is not proof");
  assert.equal(idle({ engine: engine({ provider_calls_in_flight: 0 }), host: { known: true, busy: [{}] } }), false);
});

await check("S2 a busy engine, an open turn or a silent engine is never stopped", async () => {
  for (const busy of [{ calls: 3 }, { turns: [{ reasons: ["cursor-tool"] }] }, { deaf: true }]) {
    const m = Object.assign(machine(), busy);
    assert.equal(await m.swap(), 75, JSON.stringify(busy));
    untouched(m);
    assert.match(m.alerts[0], /NOT swapping/);
  }
});

await check("S3 an idle engine is replaced, and the supervisor is told before the stop", async () => {
  const m = machine();
  assert.equal(await m.swap(), 0);
  assert.deepEqual(m.events, ["reserve", "stop 100", "start 200", "handoff 200"]);
  assert.equal(m.engine.bytes, "MZ new");
  assert.deepEqual([...m.files.keys()].sort(), ["built", "live"], "leftover copies");
});

await check("S4 a call that starts during the last hash stops the swap", async () => {
  const m = machine();
  m.onHash = (file) => { if (file === "live.new" && m.now > 0) m.calls = 1; };
  assert.equal(await m.swap(), 75);
  untouched(m);
});

await check("S5 a staged file someone else replaced is never installed", async () => {
  const m = machine();
  m.onSleep = () => m.files.set("live.new", "MZ someone else");
  assert.equal(await m.swap(), 13);
  untouched(m);
});

await check("S6 an engine that does not start is undone, and not tried again", async () => {
  const m = machine({ broken: ["MZ new"] });
  assert.equal(await m.swap(), 3);
  assert.deepEqual([m.files.get("live"), m.engine?.bytes], ["MZ old", "MZ old"], "Flash was left on the broken engine");
  const before = m.engine.pid;
  assert.equal(await m.swap(), 14, "the same broken build was installed again");
  assert.equal(m.engine.pid, before);
  m.files.set("built", "MZ newer");
  assert.equal(await m.swap(), 0, "the next build must still install");
  assert.equal(m.engine.bytes, "MZ newer");
  assert.equal(m.files.has("live.failed"), false);
});

await check("S7 with no engine running, the new one is in place at once", async () => {
  const m = machine();
  m.engine = null;
  assert.equal(await m.swap(), 0);
  assert.equal(m.files.get("live"), "MZ new");
  assert.deepEqual(m.events, []);
});

await check("S8 a file that is not a program is refused", async () => {
  const m = machine();
  m.files.set("built", "<html>");
  assert.equal(await m.swap(), 10);
  untouched(m);
});

await check("S9 an engine that will not stop is left to the supervisor", async () => {
  const m = machine();
  m.stoppable = false;
  assert.equal(await m.swap(), 11);
  assert.deepEqual(m.events, ["reserve", "stop 100", "clear"]);
  assert.equal(m.engine.pid, 100);
});

await check("S10 when the swap cannot start the engine, the supervisor's start counts", async () => {
  const m = machine();
  m.startable = false;
  m.onSleep = () => { if (!m.engine) m.start(); };
  assert.equal(await m.swap(), 0);
  assert.equal(m.engine.bytes, "MZ new");
});

// 2026-12-23 14:32Z: the engine ran as administrator and the swap did not.
// Windows answered EPERM, the swap read that as "already stopped", and the new
// engine could not start beside the old one.
await check("S13 an engine this process may not stop is left alone, before any file moves", async () => {
  const m = machine();
  m.mayStop = false;
  assert.equal(await m.swap(), 15);
  untouched(m);
  assert.equal(m.files.get("live"), "MZ old");
  assert.equal(m.files.has("live.failed"), false, "a good build was marked as broken");
  assert.match(m.alerts[0], /administrator/);
});

await check("S14 a process we may not signal is alive; one that is gone is not", () => {
  const kill = process.kill;
  const answer = (code) => { process.kill = () => { if (code) throw Object.assign(new Error(code), { code }); return true; }; };
  try {
    answer("EPERM");
    assert.deepEqual([pidAlive(100), mayStop(100)], [true, false]);
    answer("ESRCH");
    assert.deepEqual([pidAlive(100), mayStop(100)], [false, false]);
    answer("");
    assert.deepEqual([pidAlive(100), mayStop(100)], [true, true]);
    assert.deepEqual([pidAlive(0), pidAlive(NaN), mayStop(0)], [false, false, false]);
  } finally {
    process.kill = kill;
  }
});

await check("S15 the database is shrunk between the stop and the start, and the original goes last", async () => {
  const m = machine({ shrink: () => "87 GB -> 5 GB" });
  assert.equal(await m.swap(), 0);
  assert.deepEqual(m.events, ["reserve", "stop 100", "shrink", "start 200", "handoff 200", "drop original"]);
});

await check("S16 a shrink that fails never keeps the engine down", async () => {
  const m = machine({ shrink: () => { throw new Error("disk full"); } });
  assert.equal(await m.swap(), 0);
  assert.equal(m.engine.bytes, "MZ new");
  assert.match(m.alerts[0], /not shrunk.*disk full/);
});

await check("S17 an engine that does not start gets the original database back too", async () => {
  const m = machine({ broken: ["MZ new"], shrink: () => "" });
  assert.equal(await m.swap(), 3);
  assert.equal(m.engine.bytes, "MZ old");
  assert.deepEqual(m.events.slice(-4), ["stop 200", "undo shrink", "start 201", "handoff 201"]);
  assert.equal(m.events.includes("drop original"), false);
});

await check("S18 when the supervisor starts the engine, it is let go only after the shrink", async () => {
  const m = machine({ bySupervisor: true, shrink: () => "" });
  m.onSleep = () => { if (!m.engine && m.events.at(-1) === "clear") m.start(); };
  assert.equal(await m.swap(), 0);
  assert.deepEqual(m.events, ["reserve", "stop 100", "shrink", "clear", "drop original"]);
});

// 2026-12-23: the first shrink failed but its engine was installed, so asking
// again ended at "nothing to swap" and the database would have stayed at 87 GB.
await check("S19 a shrink still runs when the engine is already the newest build", async () => {
  const same = (options) => { const m = machine(options); m.files.set("built", "MZ old"); return m; };
  const plain = same();
  assert.equal(await plain.swap(), 0);
  untouched(plain);
  const m = same({ shrink: () => "" });
  assert.equal(await m.swap(), 0);
  assert.deepEqual(m.events, ["reserve", "stop 100", "shrink", "start 200", "handoff 200", "drop original"]);
  assert.deepEqual([...m.files.keys()].sort(), ["built", "live"], "leftover copies");
});

await check("S20 a restart that fails after a shrink does not mark the running build as broken", async () => {
  const m = machine({ shrink: () => "" });
  m.files.set("built", "MZ old");
  m.startable = false;
  assert.equal(await m.swap(), 3);
  assert.equal(m.events.includes("undo shrink"), true);
  assert.equal(m.files.get("live"), "MZ old");
  assert.equal(m.files.has("live.failed"), false);
});

await check("S11 the command refuses to run without --approved, and an agent shell cannot run it", () => {
  const run = spawnSync(process.execPath, [path.join(HERE, "_swap_engine_idle.mjs")], { windowsHide: true, encoding: "utf8" });
  assert.equal(run.status, 64);
  assert.match(run.stderr, /needs --approved/);
  assert.match(fs.readFileSync(path.join(HERE, "self-gate.mjs"), "utf8"), /_swap_engine_idle/);
});

const handlers = path.join(HERE, "..", "cursor-byok", "server", "src", "api", "cursor", "handlers.rs");
if (fs.existsSync(handlers)) {
  await check("S12 the engine serves the route the swap asks", () => {
    assert.ok(fs.readFileSync(handlers, "utf8").includes('"/__byok-api__/api/engine-state"'));
  });
}

console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
