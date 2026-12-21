/**
 * Idle-gated engine swap for cursor-byok-desktop.
 *
 * Owner's rule: a restart never cuts a chat. The engine is the process behind
 * :54370, and every open chat's turn, every subagent turn and every
 * tool-argument stream is a provider call inside it. Measured 2026-11-17 in
 * `flash-supervisor.log`: eight engine deaths (12:04, 12:09, 12:13, 12:16,
 * 16:07, 16:13, 17:07 x2), each matching a cursor-byok commit — the engine was
 * restarted while the old process served traffic.
 *
 * Incident 2026-11-18: this file's own proof stopped the live engine twice.
 * Two defects, both fixed here and both covered by a regression proof:
 *   D1 the kill target came from real `netstat :54370` and the stop was a real
 *      `process.kill`, so a proof that pointed the *health* checks at fake
 *      ports still killed the production process. Every side effect
 *      (engine pid, stop, binary replace, clock) is now an injected function,
 *      and the CLI refuses to run unless `--approved` is passed.
 *   D2 a missing/unreadable engine DB was read as "known, no rows", which is
 *      idle. The reader now opens read-only, refuses when the file is absent,
 *      and returns `known: false` on every failure, which the decision treats
 *      as busy.
 *
 * Shape (same rails as `_reload_slot_now.mjs`, §83):
 *   1. Preflight: the built binary exists, starts with "MZ", SHA-256 logged;
 *      a truncated file is refused before anything is staged.
 *   2. Stage: copy to `<live>.new` on the same volume, hash verified.
 *   3. Wait for idle: poll the engine's own counter, the `llm_calls` running
 *      rows (old builds) and the provider host's `/health.busy`, until all
 *      agree and that has held for a quiet window.
 *   4. Swap: stop the engine, verify it exited, keep a rollback copy, rename
 *      the staged file into place.
 *   5. Confirm: the engine answers as a NEW pid.
 *   6. Ceiling (default 6 h): GIVE UP, exit 75, ALERT line; old engine keeps
 *      running and the new bytes stay staged. Never forces.
 *
 * Usage — launch detached, then end the turn:
 *   Start-Process -WindowStyle Hidden -FilePath node -ArgumentList `
 *     'C:\Users\armad\Documents\reversecursor\bridge\_swap_engine_idle.mjs --approved'
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describeEvidence, idleDecision } from "./swap-engine-idle-decision.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

export const defaultPaths = (env = process.env) => {
  const vendor =
    env.FLASH_ENGINE_VENDOR ||
    path.join(ROOT, "bridge", "vendor", "cursor-byok", "cursor-byok-desktop.exe");
  return {
    vendor,
    staged: `${vendor}.new`,
    previous: `${vendor}.previous`,
    built:
      env.FLASH_ENGINE_SRC ||
      path.join(ROOT, "cursor-byok", "target", "release", "cursor-byok-desktop.exe"),
    log: path.join(HERE, "_swap_engine_idle.log"),
    alertLog: path.join(HERE, "_swap_engine_idle.ALERT.log"),
    pidFile: path.join(HERE, "_swap_engine_idle.pid"),
  };
};

/**
 * The whole swap, with every side effect supplied by the caller:
 *
 *   engineState(port) -> {reachable, state}
 *   hostBusy()        -> {known, busy} | null
 *   dbRunningCalls()  -> {known, rows} | null
 *   enginePid()       -> number (0 = nothing listening)
 *   stopEngine(pid)   -> void (throws on failure)
 *   pidAlive(pid)     -> boolean
 *   clock()           -> ms
 *   sleep(ms)         -> Promise
 *   fs                -> {exists, statSize, copy, rename, remove, hash, isExecutable}
 *   log(line), alert(line)
 *   config            -> {servicePort, hostPort, graceMs, idleWindowMs, maxWaitMs, pollMs, respawnTimeoutMs}
 *
 * Returns an exit code. A proof passes fakes here and never touches a process.
 */
export async function runSwap(deps) {
  const {
    engineState,
    hostBusy,
    dbRunningCalls,
    enginePid,
    stopEngine,
    pidAlive,
    clock,
    sleep,
    fs,
    log,
    alert,
    config,
    paths,
  } = deps;

  if (!fs.exists(paths.built)) {
    alert(`built binary missing: ${paths.built} — engine untouched`);
    return 10;
  }
  if (!fs.isExecutable(paths.built)) {
    alert(`built binary is not a Windows executable: ${paths.built} — engine untouched`);
    return 10;
  }
  const stagedHash = fs.hash(paths.built);
  const liveHash = fs.exists(paths.vendor) ? fs.hash(paths.vendor) : "";
  log(
    `built sha256=${stagedHash} bytes=${fs.statSize(paths.built)} ` +
      `live sha256=${liveHash || "(none)"}`,
  );
  if (stagedHash === liveHash) {
    log("built binary is already the live binary — nothing to swap");
    return 0;
  }
  fs.copy(paths.built, paths.staged);
  if (fs.hash(paths.staged) !== stagedHash) {
    alert("staged copy does not match the built binary — engine untouched");
    return 10;
  }
  log(`staged ${paths.staged} (sha256 verified)`);
  log(
    `watching :${config.servicePort}/__byok-api__/api/engine-state, the llm_calls running rows ` +
      `(engine builds that predate that route) and :${config.hostPort}/health ` +
      `(idle window ${config.idleWindowMs}ms, ceiling ${config.maxWaitMs}ms)`,
  );

  log(`grace ${config.graceMs}ms (the launching turn is still streaming)`);
  await sleep(config.graceMs);

  const started = clock();
  let quietSince = null;
  let lastBusyLine = 0;
  while (true) {
    const engine = await engineState(config.servicePort);
    const host = await hostBusy();
    const dbRunning = dbRunningCalls();
    const decision = idleDecision({ engine, dbRunning, host, nowMs: clock() });
    const evidence = describeEvidence({ engine, dbRunning, host });
    if (decision.idle) {
      if (quietSince === null) quietSince = clock();
      if (clock() - quietSince >= config.idleWindowMs) {
        log(`idle: ${decision.reason}; quiet for ${clock() - quietSince}ms [${evidence}]`);
        break;
      }
    } else {
      quietSince = null;
      if (clock() - lastBusyLine >= 10_000) {
        log(`waiting: ${decision.reason} [${evidence}]`);
        lastBusyLine = clock();
      }
    }
    if (clock() - started >= config.maxWaitMs) {
      alert(
        `ceiling ${config.maxWaitMs}ms reached with work in flight (${decision.reason}) — NOT swapping; ` +
          `old engine keeps running, new bytes stay staged at ${paths.staged}`,
      );
      return 75;
    }
    await sleep(config.pollMs);
  }

  const pid = await enginePid();
  if (!pid) {
    log("no engine listening on :54370 — nothing to swap; staged bytes left for the next start");
    return 2;
  }
  // The staged file can change while the swap waits hours for an idle engine:
  // on 2026-11-20 another process overwrote it with an unreviewed build twice.
  // Re-hash it right before the engine is stopped, so only the bytes this run
  // staged (and logged) can ever go live.
  const stagedNow = fs.exists(paths.staged) ? fs.hash(paths.staged) : null;
  if (stagedNow !== stagedHash) {
    alert(
      `staged binary changed while waiting (now ${stagedNow || "missing"}, staged ${stagedHash}) — NOT swapping; engine untouched`,
    );
    return 13;
  }
  log(`engine pid=${pid} idle; swapping`);
  // Put the new binary in place BEFORE stopping the engine. Windows locks a
  // running exe's file against being replaced, and the supervisor respawns
  // the engine ~2 s after it dies, so replacing it after the stop raced the
  // respawn and failed with EPERM (2026-11-20 13:49Z, 2026-11-21 20:57Z and
  // 21:22Z). A running exe CAN be renamed aside, and its process keeps
  // running from the renamed file, so: move live -> previous, staged -> live,
  // then stop; the supervisor's respawn starts the new binary.
  try {
    fs.rename(paths.vendor, paths.previous);
  } catch (error) {
    alert(`could not move the live binary aside (${error?.message || error}) — engine untouched`);
    return 12;
  }
  try {
    fs.rename(paths.staged, paths.vendor);
  } catch (error) {
    alert(`rename of the staged binary failed (${error?.message || error}); restoring the previous binary — engine untouched`);
    try {
      fs.rename(paths.previous, paths.vendor);
    } catch {
      /* nothing else to try */
    }
    return 12;
  }
  try {
    // Reserve the respawn BEFORE the stop (see the start below): the
    // supervisor sees the death within ~130 ms and must find this, not spawn.
    config.reserveHandoff?.();
  } catch (error) {
    log(`could not reserve the engine handoff (${error?.message || error})`);
  }
  try {
    await stopEngine(pid);
  } catch (error) {
    try { config.clearHandoff?.(); } catch { /* expires on its own */ }
    alert(`could not stop engine pid ${pid}: ${error?.message || error} — the new binary is in place and starts on the next respawn`);
    return 11;
  }
  const exitDeadline = clock() + 10_000;
  while (pidAlive(pid) && clock() < exitDeadline) await sleep(200);
  if (pidAlive(pid)) {
    alert(`engine pid ${pid} did not exit in 10 s — the new binary is in place and starts on the next respawn`);
    return 11;
  }
  log(`live binary replaced (sha256=${stagedHash}); starting the new engine now`);

  // A planned swap starts the new engine itself, right after the old one is
  // gone. Waiting for the supervisor cost 6.4 s on 2026-11-29: its engine
  // watch polls every 5 s and then applies a 2 s crash backoff, while the
  // engine itself listens 0.25 s after it starts. During those seconds every
  // Cursor request fails with ECONNREFUSED. The supervisor adopts an engine it
  // finds on :54370, so starting it here leaves supervision unchanged.
  //
  // The supervisor must know a swap is in progress BEFORE the old engine
  // dies. Measured 2026-12-19 01:00:23Z: the handoff was written after the
  // new engine started (180 ms after the stop), but the supervisor saw the
  // death 133 ms after the stop, found no handoff, and spawned a second
  // engine. Both raced for :54370/:55613; the swap's engine lost, fell back to
  // random ports (60576/60579), and became the one that survived. The judge,
  // which calls :55613, then failed with "the engine's external API is off or
  // has no key" and paused the goal. So the handoff is a reservation written
  // before the stop, and names the real pid as soon as it exists.
  const quickStart = clock();
  let startedPid = 0;
  try {
    startedPid = config.startEngine ? await config.startEngine() : 0;
  } catch (error) {
    log(`direct start failed (${error?.message || error}); the supervisor's respawn will start it`);
    try { config.clearHandoff?.(); } catch { /* the reservation expires on its own */ }
  }
  if (startedPid) {
    log(`started engine pid=${startedPid} ${clock() - quickStart}ms after the stop`);
    try {
      config.writeHandoff?.(startedPid);
    } catch (error) {
      log(`could not write the engine handoff (${error?.message || error})`);
    }
  }

  const respawnStart = clock();
  while (clock() - respawnStart < config.respawnTimeoutMs) {
    await sleep(1_000);
    const engine = await engineState(config.servicePort);
    const newPid = engine.reachable && engine.state ? Number(engine.state.pid) : 0;
    if (newPid && newPid !== pid) {
      log(`respawned engine pid=${newPid}`);
      try {
        fs.remove(paths.previous);
      } catch {
        /* keep the rollback copy if it resists */
      }
      return 0;
    }
  }
  alert(
    `engine did not answer as a new process within ${config.respawnTimeoutMs}ms; ` +
      `the supervisor owns it now (previous binary kept at ${paths.previous})`,
  );
  return 3;
}

// ------------------------------------------------------------------ real deps

function realLog(paths) {
  return (line) => {
    const text = `${new Date().toISOString()} [${process.pid}] ${line}\n`;
    try { appendFileSync(paths.log, text); } catch { /* best effort */ }
    try { process.stderr.write(text); } catch { /* detached stderr may be closed */ }
  };
}

function realAlert(paths, log) {
  return (line) => {
    log(`ALERT: ${line}`);
    try {
      appendFileSync(paths.alertLog, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
    } catch { /* best effort */ }
  };
}

/**
 * The engine's service port. `network_ports` is rewritten by the engine on
 * every start and flash.ps1 reads it the same way; a stale constant would poll
 * a dead port and never see idle.
 */
function readServicePort(env = process.env) {
  if (env.FLASH_SERVICE_PORT) return Number(env.FLASH_SERVICE_PORT);
  const db = env.FLASH_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
  try {
    const script = [
      "import json, sqlite3",
      `con = sqlite3.connect(${JSON.stringify(`file:${db}?mode=ro`)}, uri=True)`,
      "row = con.execute(\"SELECT value_json FROM service_settings WHERE setting_key='network_ports'\").fetchone()",
      "print(json.loads(row[0]).get('service_port', '') if row else '')",
    ].join("\n");
    const result = spawnSync("python", ["-c", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const port = Number(String(result?.stdout || "").trim());
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {
    /* fall through */
  }
  return 56374;
}

/**
 * Running provider calls as the engine's table records them — the oracle for
 * an engine build that predates `engine-state`.
 *
 * A missing database is `known: false`, never "no rows": the 2026-11-18
 * incident came from `sqlite3.connect` creating an empty DB for a bad path and
 * the empty result reading as idle. Read-only URI, no writes, and every
 * failure answers unknown.
 */
export function readDbRunningCalls(env = process.env) {
  const db = env.FLASH_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
  if (!existsSync(db)) return { known: false, rows: [] };
  try {
    const script = [
      "import json, sqlite3, sys",
      `con = sqlite3.connect(${JSON.stringify(`file:${db}?mode=ro`)}, uri=True)`,
      "rows = con.execute(\"SELECT call_id, created_at_ms, status FROM llm_calls ORDER BY created_at_ms DESC LIMIT 50\").fetchall()",
      "sys.stdout.write(json.dumps([{'call_id': r[0], 'created_at_ms': r[1], 'status': r[2]} for r in rows]))",
    ].join("\n");
    const result = spawnSync("python", ["-c", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (result?.status !== 0) return { known: false, rows: [] };
    const rows = JSON.parse(String(result.stdout || ""));
    if (!Array.isArray(rows)) return { known: false, rows: [] };
    return { known: true, rows };
  } catch {
    return { known: false, rows: [] };
  }
}

function realEnginePid(servicePort) {
  // The proxy port Cursor uses is not fixed: the engine takes 54370 when it is
  // free and a random port otherwise (measured 2026-12-04: 54370 was held by a
  // leftover, the live engine listens on 65180, and this lookup refused to
  // swap). Ask the engine itself who it is; netstat on a fixed port is the
  // fallback only.
  return (async () => {
    // Same service port the idle poll reads (FLASH_SERVICE_PORT or the port the
    // engine recorded in network_ports in its settings) - not a constant:
    // 2026-12-21 the live engine answered on 60576 while 55613/54370 were dead,
    // and the swap said "no engine listening on :54370" on an idle engine.
    const port = Number(servicePort) > 0 ? Number(servicePort) : Number(process.env.FLASH_SERVICE_PORT) || 55613;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/engine-state`, {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        const state = await response.json();
        const pid = Number(state?.pid);
        if (pid > 0) return pid;
      }
    } catch {
      /* fall through to the port lookup */
    }
    return new Promise((resolve) => {
      const child = spawn("netstat", ["-ano"], { windowsHide: true });
      let out = "";
      child.stdout.on("data", (chunk) => { out += String(chunk); });
      child.on("exit", () => {
        const match = out.match(/127\.0\.0\.1:54370\s+.*LISTENING\s+(\d+)/);
        resolve(match ? Number(match[1]) : 0);
      });
      child.on("error", () => resolve(0));
    });
  })();
}

async function main() {
  const paths = defaultPaths();
  const log = realLog(paths);
  const alert = realAlert(paths, log);

  // A swap is a privileged operation: only the documented detached launcher
  // passes `--approved`. `self-gate.mjs` also refuses this file by name from an
  // agent shell, so the two together mean no chat can swap the engine.
  if (!process.argv.includes("--approved")) {
    process.stderr.write(
      "refused: engine swap needs --approved; launch it detached per bridge/RUN.md\n",
    );
    process.exitCode = 64;
    return;
  }
  if (existsSync(paths.pidFile)) {
    const other = Number(readFileSync(paths.pidFile, "utf8").trim());
    let alive = false;
    try { process.kill(other, 0); alive = true; } catch { /* gone */ }
    if (alive && other !== process.pid) {
      log(`another swap pid=${other} is running — exiting`);
      return;
    }
  }
  writeFileSync(paths.pidFile, String(process.pid), "utf8");
  process.on("exit", () => { try { unlinkSync(paths.pidFile); } catch { /* ok */ } });

  log("engine swap scheduler start");
  const env = process.env;
  const code = await runSwap({
    paths,
    log,
    alert,
    config: {
      servicePort: readServicePort(env),
      hostPort: Number(env.FLASH_HOST_PORT) || 8766,
      graceMs: Number(env.FLASH_ENGINE_SWAP_GRACE_MS ?? 20_000),
      idleWindowMs: Number(env.FLASH_ENGINE_SWAP_IDLE_WINDOW_MS ?? 15_000),
      maxWaitMs: Number(env.FLASH_ENGINE_SWAP_MAX_WAIT_MS ?? 6 * 60 * 60 * 1000),
      pollMs: 1_000,
      respawnTimeoutMs: 60_000,
      // Start the new engine exactly the way the supervisor does (§51b:
      // detached, --autostart, REVERSECURSOR_FLASH=1, cwd = bridge), so the
      // supervisor's adoption finds it on :54370 and watches it as its own.
      startEngine: async () => {
        const exe = path.join(HERE, "vendor", "cursor-byok", "cursor-byok-desktop.exe");
        // Same as the supervisor: the engine's output is kept, so a silent
        // death leaves its panic or abort message behind.
        const out = openSync(path.join(HERE, "engine-stderr.log"), "a");
        const child = spawn(exe, ["--autostart"], {
          cwd: HERE,
          windowsHide: true,
          stdio: ["ignore", out, out],
          env: { ...env, REVERSECURSOR_FLASH: "1" },
          detached: true,
        });
        child.unref();
        return child.pid || 0;
      },
      // Names the engine just started, for the supervisor to adopt (expires
      // after 60 s so a stale file never pins a dead pid).
      writeHandoff: (pid) => {
        writeFileSync(
          path.join(HERE, "engine-handoff.json"),
          JSON.stringify({ pid, until: Date.now() + 60_000 }),
        );
      },
      // Written before the old engine is stopped: "a swap is starting the
      // next engine; do not spawn one". No pid yet. Short-lived (20 s), so a
      // swap that dies here leaves the supervisor to respawn as usual.
      reserveHandoff: () => {
        writeFileSync(
          path.join(HERE, "engine-handoff.json"),
          JSON.stringify({ pid: 0, reserved: true, until: Date.now() + 20_000 }),
        );
      },
      clearHandoff: () => {
        try { unlinkSync(path.join(HERE, "engine-handoff.json")); } catch { /* already gone */ }
      },
    },
    engineState: async (port) => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/engine-state`, {
          signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) return { reachable: false, state: null };
        return { reachable: true, state: await response.json() };
      } catch {
        return { reachable: false, state: null };
      }
    },
    hostBusy: async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${Number(env.FLASH_HOST_PORT) || 8766}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) return { known: false, busy: [] };
        const body = await response.json();
        if (!Array.isArray(body?.busy)) return { known: false, busy: [] };
        return {
          known: true,
          busy: body.busy.filter((row) => {
            const reasons = Array.isArray(row?.reasons) ? row.reasons : [];
            return reasons.some((reason) => reason !== "turn-open");
          }),
        };
      } catch {
        return { known: false, busy: [] };
      }
    },
    dbRunningCalls: () => readDbRunningCalls(env),
    enginePid: () => realEnginePid(readServicePort(env)),
    stopEngine: (pid) => { process.kill(pid); },
    pidAlive: (pid) => {
      if (!pid) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    },
    clock: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    fs: {
      exists: (file) => existsSync(file),
      statSize: (file) => statSync(file).size,
      copy: (from, to) => copyFileSync(from, to),
      rename: (from, to) => renameSync(from, to),
      remove: (file) => unlinkSync(file),
      hash: sha256,
      isExecutable,
    },
  });
  // s74: never process.exit() after a fetch (libuv assert on Node 24/Windows).
  process.exitCode = code;
}

function sha256(file) {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** A Windows executable starts with "MZ"; a truncated or wrong file is
 *  refused before the live binary is touched. */
function isExecutable(file) {
  try {
    const fd = openSync(file, "r");
    const head = Buffer.alloc(2);
    readSync(fd, head, 0, 2, 0);
    closeSync(fd);
    return head[0] === 0x4d && head[1] === 0x5a;
  } catch {
    return false;
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main().catch((error) => {
    const paths = defaultPaths();
    try {
      appendFileSync(
        paths.log,
        `${new Date().toISOString()} [${process.pid}] fatal: ${error?.stack || error?.message || error}\n`,
      );
    } catch { /* best effort */ }
    process.exitCode = 4;
  });
}
