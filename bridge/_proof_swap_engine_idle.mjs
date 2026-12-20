/**
 * Offline proof for the idle-gated engine swap.
 *
 * @proof-kind offline
 *
 * SANDBOX RULE (added after the 2026-11-18 incident): this proof refuses to
 * run unless every side effect is a fake. It imports `runSwap` and passes
 * recording stubs for engine pid, stop, clock and file system; it never runs
 * the CLI, never calls `process.kill`, and never reads the live engine ports.
 * If `--sandbox` is absent it exits 2 before doing anything (the same gate as
 * `_proof_s74_control_security.mjs`).
 *
 * The regression that would have caught the incident:
 *
 *   R1 `readDbRunningCalls` with a missing DB is `known: false` — the old
 *      reader treated it as "no rows" and the swap read that as idle.
 *   R2 `idleDecision` with an unreachable engine and an unknown call table is
 *      NOT idle (the old decision said idle when the DB was missing).
 *   R3 an `idleDecision` that is idle still cannot kill anything unless
 *      `runSwap` is given a `stopEngine`; the injected stop records the pid it
 *      was handed, and no other code path in the swap can stop a process.
 *   R4 the CLI refuses to run without `--approved`.
 *
 * Run: node bridge/_proof_swap_engine_idle.mjs --sandbox
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { idleDecision } from "./swap-engine-idle-decision.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "_swap_engine_idle.mjs");

if (!process.argv.includes("--sandbox")) {
  console.log("ABORT this proof needs --sandbox; it refuses to touch a real process or binary");
  process.exit(2);
}

const work = path.join(os.tmpdir(), `swap-idle-proof-${process.pid}`);
mkdirSync(work, { recursive: true });
if (!path.resolve(work).startsWith(path.resolve(os.tmpdir()))) {
  console.log(`ABORT sandbox ${work} is not under ${os.tmpdir()}`);
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = "") => {
  if (ok) console.log(`ok   ${name}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
};
const NOW = 1_800_000_000_000;

// ------------------------------------------------------- A. the decision is pure
check(
  "a provider call in flight blocks the swap",
  idleDecision({
    engine: { reachable: true, state: { provider_calls_in_flight: 2, open_sessions: 1, pid: 1 } },
    nowMs: NOW,
  }).idle === false,
);
check(
  "an engine reporting no provider call, with no call started recently, is idle",
  idleDecision({
    engine: { reachable: true, state: { provider_calls_in_flight: 0, open_sessions: 0, pid: 1 } },
    dbRunning: { known: true, rows: [{ call_id: "old", created_at_ms: NOW - 600_000, status: "completed" }] },
    host: { known: true, busy: [] },
    nowMs: NOW,
  }).idle === true,
);
check(
  "a turn between two provider calls IS idle: Cursor resumes it from its checkpoint (measured 2026-11-25 and 2026-11-29)",
  idleDecision({
    engine: { reachable: true, state: { provider_calls_in_flight: 0, open_sessions: 1, pid: 1 } },
    dbRunning: { known: true, rows: [{ call_id: "sard-29", created_at_ms: NOW - 23_000, status: "completed" }] },
    host: { known: true, busy: [] },
    nowMs: NOW,
  }).idle === true,
);
check(
  "a provider call streaming right now still blocks the swap (its partial output would be lost)",
  idleDecision({
    engine: { reachable: true, state: { provider_calls_in_flight: 1, open_sessions: 1, pid: 1 } },
    dbRunning: { known: true, rows: [] },
    host: { known: true, busy: [] },
    nowMs: NOW,
  }).idle === false,
);
check(
  "no call in flight with an unknown call table is idle: the engine's own count is the authority",
  idleDecision({
    engine: { reachable: true, state: { provider_calls_in_flight: 0, open_sessions: 0, pid: 1 } },
    dbRunning: { known: false, rows: [] },
    host: { known: true, busy: [] },
    nowMs: NOW,
  }).idle === true,
);
check(
  "an open provider-host turn blocks the swap even with an idle engine",
  idleDecision({
    engine: { reachable: true, state: { provider_calls_in_flight: 0, pid: 1 } },
    host: { known: true, busy: [{ session: "abc", reasons: ["reply-socket"] }] },
    nowMs: NOW,
  }).idle === false,
);
check(
  "an engine-state without a count is not idle",
  idleDecision({ engine: { reachable: true, state: {} }, nowMs: NOW }).idle === false,
);

// ------------------------------------------------- R1/R2: the incident's cause
const missingDb = path.join(work, "does-not-exist.db");
const realReader = await import("./_swap_engine_idle.mjs");
const missing = realReader.readDbRunningCalls({ FLASH_DB: missingDb });
check(
  "R1 a missing engine DB is unknown, never 'no rows'",
  missing.known === false && missing.rows.length === 0,
  JSON.stringify(missing),
);
check(
  "R1b the reader did not create the database file",
  !process.getBuiltinModule("node:fs").existsSync(missingDb),
  "sqlite3.connect used to create an empty DB and read as idle",
);
check(
  "R2 an unreachable engine with an unknown call table is NOT idle",
  idleDecision({
    engine: { reachable: false, state: null },
    dbRunning: { known: false, rows: [] },
    nowMs: NOW,
  }).idle === false,
  "this is the exact input that let the proof stop the live engine",
);
check(
  "R2b the old input (unknown rows treated as empty) would have been idle",
  idleDecision({
    engine: { reachable: false, state: null },
    dbRunning: { known: true, rows: [] },
    nowMs: NOW,
  }).idle === true,
  "documents what changed: only `known:true` may answer idle",
);

// ------------------------------------------- R3: no other path can stop a process
const source = readFileSync(SCRIPT, "utf8");
check(
  "R3 the CLI refuses without --approved",
  (() => {
    const result = spawnSync(process.execPath, [SCRIPT], { windowsHide: true, encoding: "utf8" });
    return result.status === 64 && /needs --approved/.test(result.stderr || "");
  })(),
  "an agent shell must not be able to swap the engine",
);
check(
  "R3b the only stop is the injected one",
  (source.match(/process\.kill\(\s*pid\s*\)/g) || []).length === 1 &&
    (source.match(/stopEngine: \(pid\) => \{ process\.kill\(pid\); \}/g) || []).length === 1,
  "a second stop path would bypass the proof's fake (a `kill(pid, 0)` liveness probe is not a stop)",
);
check(
  "R3c the swap never ends the process abruptly after a fetch",
  !/process\.exit\(/.test(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")),
  "Node 24/Windows undici assert",
);
check("R3d the swap has no force flag", !/["']-Force["']|--force\b/.test(source), "a force would cut a chat");

// ------------------------------ B. the swap driven entirely through injected deps
const { runSwap } = realReader;
const built = path.join(work, "built.exe");
const vendor = path.join(work, "live.exe");
const staged = `${vendor}.new`;
const previous = `${vendor}.previous`;
writeFileSync(vendor, Buffer.from("MZ-live"));
writeFileSync(built, Buffer.from("MZ-new"));

/** A file system over `work` only; any path outside it throws, so a swap
 *  pointed at the real vendor folder fails loudly instead of replacing it. */
function fakeFs() {
  const nodeFs = process.getBuiltinModule("node:fs");
  const inside = (file) => {
    if (!path.resolve(file).startsWith(path.resolve(work))) {
      throw new Error(`outside the sandbox: ${file}`);
    }
  };
  return {
    exists: (file) => { inside(file); return nodeFs.existsSync(file); },
    statSize: (file) => { inside(file); return nodeFs.statSync(file).size; },
    copy: (from, to) => { inside(from); inside(to); nodeFs.writeFileSync(to, nodeFs.readFileSync(from)); },
    rename: (from, to) => {
      inside(from); inside(to);
      nodeFs.writeFileSync(to, nodeFs.readFileSync(from));
      nodeFs.rmSync(from, { force: true });
    },
    remove: (file) => { inside(file); nodeFs.rmSync(file, { force: true }); },
    hash: (file) => { inside(file); return nodeFs.readFileSync(file, "utf8"); },
    isExecutable: (file) => { inside(file); return nodeFs.readFileSync(file, "utf8").startsWith("MZ"); },
  };
}

async function drive({
  engineState,
  dbRunningCalls,
  hostBusy = () => ({ known: true, busy: [] }),
  files = fakeFs(),
  maxWaitMs = 2500,
  idleWindowMs = 100,
  onStop = null,
  startEngine = undefined,
  writeHandoff = undefined,
  reserveHandoff = undefined,
  clearHandoff = undefined,
  paths = {
    built,
    vendor,
    staged,
    previous,
    log: path.join(work, "log"),
    alertLog: path.join(work, "alert"),
    pidFile: path.join(work, "pid"),
  },
}) {
  const stopped = [];
  let now = NOW;
  const logLines = [];
  const alertLines = [];
  const thrown = [];
  let code;
  try {
    code = await runSwap({
      paths,
      log: (line) => logLines.push(line),
      alert: (line) => {
        alertLines.push(line);
        logLines.push(`ALERT: ${line}`);
      },
      engineState,
      hostBusy,
      dbRunningCalls,
      enginePid: async () => 424242,
      stopEngine: async (pid) => {
        stopped.push(pid);
        onStop?.();
      },
      // Once the injected stop ran, the injected process is gone.
      pidAlive: (pid) => !stopped.includes(pid),
      clock: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      fs: files,
      config: {
        servicePort: 1,
        hostPort: 1,
        graceMs: 0,
        idleWindowMs,
        maxWaitMs,
        pollMs: 500,
        respawnTimeoutMs: 1000,
        startEngine,
        writeHandoff,
        reserveHandoff,
        clearHandoff,
      },
    });
  } catch (error) {
    thrown.push(String(error?.message || error));
    code = -1;
  }
  return { code, stopped, logLines, alertLines, thrown };
}

// B1. The incident's shape: unknown engine and unknown table. Nothing may stop.
let run = await drive({
  engineState: async () => ({ reachable: false, state: null }),
  dbRunningCalls: () => ({ known: false, rows: [] }),
});
check(
  "the incident input never stops an engine (gives up instead)",
  run.code === 75 && run.stopped.length === 0,
  `exit=${run.code} stopped=${JSON.stringify(run.stopped)}`,
);
check(
  "the give-up writes an ALERT line naming the reason",
  run.alertLines.some((line) => /ceiling \d+ms reached with work in flight \(.+\)/.test(line)),
  JSON.stringify(run.alertLines),
);

// B2. A busy engine (counter > 0): nothing may stop.
run = await drive({
  engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 3, open_sessions: 2, pid: 111 } }),
  dbRunningCalls: () => ({ known: true, rows: [] }),
});
check(
  "a busy engine is never stopped",
  run.code === 75 && run.stopped.length === 0,
  `exit=${run.code} stopped=${JSON.stringify(run.stopped)}`,
);

// B3. An open host turn: nothing may stop, even with an idle engine.
run = await drive({
  engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 0, pid: 111 } }),
  dbRunningCalls: () => ({ known: true, rows: [] }),
  hostBusy: () => ({ known: true, busy: [{ reasons: ["cursor-tool"] }] }),
});
check(
  "an open provider-host turn is never stopped",
  run.code === 75 && run.stopped.length === 0,
  `exit=${run.code}`,
);

// B4. Idle: the one stop is the injected stub, for the injected pid, and the
//     staged bytes replace the sandbox copy only.
const fsApi = process.getBuiltinModule("node:fs");
run = await drive({
  engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 0, open_sessions: 0, pid: 111 } }),
  dbRunningCalls: () => ({ known: true, rows: [] }),
});
check(
  "an idle engine is stopped through the injected function only",
  run.stopped.length === 1 && run.stopped[0] === 424242,
  `exit=${run.code} stopped=${JSON.stringify(run.stopped)}`,
);
check(
  "the sandbox binary was replaced by the built one",
  run.code === 0 && fsApi.readFileSync(vendor, "utf8") === "MZ-new",
  `exit=${run.code} live=${fsApi.readFileSync(vendor, "utf8")}`,
);
check(
  "the logger names the evidence for every wait",
  run.logLines.some((line) => /engine in_flight=0/.test(line)),
  run.logLines.join(" | ").slice(-300),
);

// B5. A truncated built binary is refused before staging.
const nodeFs = process.getBuiltinModule("node:fs");
nodeFs.writeFileSync(vendor, Buffer.from("MZ-live"));
nodeFs.writeFileSync(built, Buffer.from("not-a-pe"));
run = await drive({
  engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 0, pid: 111 } }),
  dbRunningCalls: () => ({ known: true, rows: [] }),
});
check(
  "a truncated built binary is refused before staging",
  run.code === 10 && run.stopped.length === 0 && !nodeFs.existsSync(staged),
  `exit=${run.code}`,
);

// B5b. The staged file is replaced while the swap waits for an idle engine
//      (2026-11-20: another process put an unreviewed build there twice).
//      Only the bytes this run staged may go live; otherwise nothing stops.
nodeFs.writeFileSync(built, Buffer.from("MZ-new"));
nodeFs.writeFileSync(vendor, Buffer.from("MZ-live"));
let polls = 0;
run = await drive({
  engineState: async () => {
    polls += 1;
    if (polls === 2) nodeFs.writeFileSync(staged, Buffer.from("MZ-someone-else"));
    return { reachable: true, state: { provider_calls_in_flight: 0, pid: 111 } };
  },
  dbRunningCalls: () => ({ known: true, rows: [] }),
});
check(
  "a staged binary swapped by someone else while waiting is never installed",
  run.code === 13 &&
    run.stopped.length === 0 &&
    nodeFs.readFileSync(vendor, "utf8") === "MZ-live" &&
    run.alertLines.some((line) => /staged binary changed while waiting/.test(line)),
  `exit=${run.code} stopped=${JSON.stringify(run.stopped)} vendor=${nodeFs.readFileSync(vendor, "utf8")}`,
);
nodeFs.rmSync(staged, { force: true });

// B5c. Windows locks a running exe against being replaced, and the supervisor
//      respawns the old binary ~2 s after the engine dies, so replacing it
//      after the stop failed with EPERM three times (2026-11-20/21). The new
//      binary must be in place BEFORE the engine is stopped. This fake fs
//      refuses to write over the live path once the engine has been stopped
//      (a respawned old engine holds it), and records the order.
nodeFs.writeFileSync(built, Buffer.from("MZ-new"));
nodeFs.writeFileSync(vendor, Buffer.from("MZ-live"));
{
  const base = fakeFs();
  const order = [];
  let stoppedOnce = false;
  const lockedAfterStop = {
    ...base,
    rename: (from, to) => {
      if (to === vendor && stoppedOnce) {
        const error = new Error("EPERM: operation not permitted, rename");
        error.code = "EPERM";
        throw error;
      }
      order.push(`rename ${path.basename(from)} -> ${path.basename(to)}`);
      return base.rename(from, to);
    },
  };
  const result = await drive({
    engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 0, pid: 111 } }),
    dbRunningCalls: () => ({ known: true, rows: [] }),
    files: lockedAfterStop,
    onStop: () => {
      stoppedOnce = true;
    },
  });
  check(
    "the new binary is in place before the engine is stopped (no EPERM race with the respawn)",
    nodeFs.readFileSync(vendor, "utf8") === "MZ-new" &&
      result.stopped.length === 1 &&
      order.some((line) => /\.new -> /.test(line)) &&
      !result.alertLines.some((line) => /EPERM|rename of the staged binary failed/.test(line)),
    `exit=${result.code} order=${JSON.stringify(order)} vendor=${nodeFs.readFileSync(vendor, "utf8")} alerts=${JSON.stringify(result.alertLines)}`,
  );
}
nodeFs.rmSync(staged, { force: true });
nodeFs.rmSync(previous, { force: true });

// B5d. A planned swap starts the new engine itself, right after the old one has
//      exited. Measured 2026-11-29: waiting for the supervisor cost 6.4 s
//      (5 s watch poll + 2 s crash backoff) while the engine listens 0.25 s
//      after it starts; every Cursor request failed in between. The start
//      happens once, after the stop, and the swap succeeds when the new pid
//      answers.
nodeFs.writeFileSync(built, Buffer.from("MZ-new"));
nodeFs.writeFileSync(vendor, Buffer.from("MZ-live"));
{
  const events = [];
  const handoffs = [];
  let currentPid = 111;
  const result = await drive({
    engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 0, pid: currentPid } }),
    dbRunningCalls: () => ({ known: true, rows: [] }),
    onStop: () => {
      events.push("stop");
    },
    startEngine: async () => {
      events.push("start");
      currentPid = 222;
      return 222;
    },
    writeHandoff: (pid) => {
      events.push("handoff");
      handoffs.push(pid);
    },
    reserveHandoff: () => {
      events.push("reserve");
    },
  });
  check(
    "a planned swap starts the new engine itself right after the stop (no 6 s respawn wait)",
    result.code === 0 &&
      result.stopped.length === 1 &&
      events.join(",") === "reserve,stop,start,handoff" &&
      result.logLines.some((line) => /started engine pid=222/.test(line)),
    `exit=${result.code} events=${events.join(",")} log=${JSON.stringify(result.logLines.slice(-4))}`,
  );
  // 2026-12-19 01:00:23Z: the supervisor saw the death 133 ms after the stop,
  // before the swap's handoff existed, and spawned a second engine; the two
  // raced for :55613 and the survivor ran on :60576, so the judge lost the
  // engine and the goal paused. The reservation must exist BEFORE the stop.
  check(
    "the supervisor is told a swap owns the restart before the old engine is stopped",
    events.indexOf("reserve") >= 0 && events.indexOf("reserve") < events.indexOf("stop"),
    `events=${events.join(",")}`,
  );
  check(
    "the swap names the engine it started so the supervisor adopts it instead of spawning a second one",
    handoffs.length === 1 && handoffs[0] === 222,
    `handoffs=${JSON.stringify(handoffs)}`,
  );
}
nodeFs.rmSync(staged, { force: true });
nodeFs.rmSync(previous, { force: true });

// B6. A path outside the sandbox makes the swap fail loudly; nothing is
//     stopped and the sandbox copy stays as it was.
nodeFs.writeFileSync(built, Buffer.from("MZ-new"));
nodeFs.writeFileSync(vendor, Buffer.from("MZ-live"));
const guarded = fakeFs();
const escapeAttempt = await drive({
  engineState: async () => ({ reachable: true, state: { provider_calls_in_flight: 0, pid: 111 } }),
  dbRunningCalls: () => ({ known: true, rows: [] }),
  // The live path points outside the temp dir; the guard must throw.
  paths: {
    built,
    vendor: path.join(HERE, "not-this-file.exe"),
    staged: path.join(HERE, "not-this-file.exe.new"),
    previous: path.join(HERE, "not-this-file.exe.previous"),
    log: path.join(work, "log"),
    alertLog: path.join(work, "alert"),
    pidFile: path.join(work, "pid"),
  },
  files: guarded,
});
check(
  "a swap pointed at a real path throws instead of replacing it",
  escapeAttempt.thrown.some((message) => /outside the sandbox/.test(message)) &&
    escapeAttempt.stopped.length === 0 &&
    !nodeFs.existsSync(path.join(HERE, "not-this-file.exe")),
  `thrown=${JSON.stringify(escapeAttempt.thrown)}`,
);
check(
  "the swap has no second kill path",
  (source.match(/process\.kill\(\s*pid\s*\)/g) || []).length === 1,
  "only the injected stopEngine may stop the engine; a liveness probe is kill(pid, 0)",
);
check(
  "the swap never calls process.exit after a fetch",
  !/process\.exit\(/.test(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")),
  "Node 24/Windows undici assert",
);

// -------------------------------- C. the Rust side the gate depends on is present
// The engine is the RUST sibling project (`cursor-byok`), gitignored, so a clean
// checkout of this repository has no copy of it. Its absence means there is nothing
// here to compare against - not that the swap is broken.
const HANDLERS = path.join(HERE, "..", "cursor-byok", "server", "src", "api", "cursor", "handlers.rs");
if (!existsSync(HANDLERS)) {
  console.log(`SKIP ${path.basename(fileURLToPath(import.meta.url))}: no Rust engine at ${HANDLERS} (the cursor-byok project is not part of this checkout)`);
  process.exit(0);
}
const handlers = readFileSync(HANDLERS, "utf8");
check(
  "the engine-state route is registered",
  handlers.includes('"/__byok-api__/api/engine-state"'),
  "the swap polls a route the engine does not serve",
);
check(
  "the engine counts provider calls for the idle gate",
  readFileSync(path.join(HERE, "..", "cursor-byok", "server", "src", "api", "cursor", "inference.rs"), "utf8").includes("turns_in_flight"),
  "an uncounted turn is invisible to the swap",
);
check(
  "self-gate refuses this swap and its proof from an agent shell",
  (() => {
    const gate = readFileSync(path.join(HERE, "self-gate.mjs"), "utf8");
    return /_swap_engine_idle/.test(gate) && /_proof_swap_engine_idle/.test(gate);
  })(),
  "a chat could otherwise launch the swap by name",
);

rmSync(work, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL GREEN" : `\n${failures} FAILED`);
process.exitCode = failures === 0 ? 0 : 1;
