/**
 * Idle-gated engine swap for cursor-byok-desktop.
 *
 * Owner's rule: a restart never cuts a chat. Every open chat's turn, subagent
 * turn and tool-argument stream is a provider call inside the engine, and the
 * eight engine restarts of 2026-11-17 each cut the ones in flight.
 *
 * Incident 2026-11-18: this file's own proof stopped the live engine twice,
 * because the pid and the stop were real while the health checks were fakes.
 * Every side effect is an injected function now, and the CLI refuses to run
 * without `--approved`.
 *
 *   1. Preflight: the built binary exists and starts with "MZ".
 *   2. Stage: copy to `<live>.new` on the same volume, hash verified.
 *   3. Refuse at once if Windows would not let this process stop the engine.
 *      Wait until the engine counts no provider call and the provider host has
 *      no open turn, and that has held for a quiet window. An engine that is
 *      not running at all is replaced at once.
 *   4. Swap: move the live binary aside, put the staged one in place, stop the
 *      engine, start the new one.
 *   5. Confirm that a NEW pid answers. If none does, the previous engine goes
 *      back and is started, and the build that failed is not tried again.
 *   6. Ceiling (default 6 h): give up with exit 75 and an ALERT line; the old
 *      engine keeps running. Never forces.
 *
 * With `--shrink-db` the engine's database is rewritten without its empty space
 * between the stop and the start (shrink-db.mjs), about a minute for 5 GB of
 * data. The engine starts whether or not that works.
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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineDbPath, engineServiceBase } from "./engine-port.mjs";
import { mayStop, pidAlive } from "./pid-alive.mjs";
import { describeEvidence, idleDecision } from "./swap-engine-idle-decision.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const HANDOFF = path.join(HERE, "engine-handoff.json");

export const defaultPaths = (env = process.env) => {
  const vendor =
    env.FLASH_ENGINE_VENDOR ||
    path.join(ROOT, "bridge", "vendor", "cursor-byok", "cursor-byok-desktop.exe");
  return {
    vendor,
    staged: `${vendor}.new`,
    previous: `${vendor}.previous`,
    failed: `${vendor}.failed`,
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
 *   engineState()  -> {reachable, state}
 *   hostBusy()     -> {known, busy}
 *   stopEngine(pid), pidAlive(pid), mayStop(pid)
 *   clock(), sleep(ms), log(line), alert(line)
 *   fs             -> {exists, copy, rename, remove, hash, isExecutable}
 *   config         -> {graceMs, idleWindowMs, maxWaitMs, pollMs, respawnTimeoutMs,
 *                      startEngine, reserveHandoff, writeHandoff, clearHandoff,
 *                      whileStopped, undoWhileStopped, afterServing}
 *                     without startEngine, the supervisor's respawn starts it;
 *                     the last three are optional work on the stopped engine's
 *                     database, its undo, and the clean-up once it serves
 *
 * Returns an exit code. A proof passes fakes here and never touches a process.
 */
export async function runSwap(deps) {
  const { engineState, hostBusy, stopEngine, pidAlive, mayStop, clock, sleep, fs, log, alert, config, paths } = deps;
  const why = (error) => error?.message || String(error);

  if (!fs.exists(paths.built) || !fs.isExecutable(paths.built)) {
    alert(`no usable engine binary at ${paths.built} — engine untouched`);
    return 10;
  }
  const stagedHash = fs.hash(paths.built);
  const liveHash = fs.exists(paths.vendor) ? fs.hash(paths.vendor) : "";
  log(`built sha256=${stagedHash} live sha256=${liveHash || "(none)"}`);
  const sameBuild = stagedHash === liveHash;
  if (sameBuild && !config.whileStopped) {
    log("built binary is already the live binary — nothing to swap");
    return 0;
  }
  if (fs.exists(paths.failed) && fs.hash(paths.failed) === stagedHash) {
    alert(`this build did not start here before — engine untouched; delete ${paths.failed} to try it again`);
    return 14;
  }
  fs.copy(paths.built, paths.staged);
  if (fs.hash(paths.staged) !== stagedHash) {
    alert("staged copy does not match the built binary — engine untouched");
    return 10;
  }
  log(`staged ${paths.staged}; idle window ${config.idleWindowMs}ms, ceiling ${config.maxWaitMs}ms`);

  const look = async () => {
    const engine = await engineState();
    const host = await hostBusy();
    return { engine, decision: idleDecision({ engine, host }), evidence: describeEvidence({ engine, host }) };
  };

  log(`grace ${config.graceMs}ms (the launching turn is still streaming)`);
  await sleep(config.graceMs);

  const started = clock();
  let quietSince = null;
  let lastBusyLine = 0;
  let pid = 0;
  while (!pid) {
    const { engine, decision, evidence } = await look();
    if (!engine.reachable) {
      // Windows refuses to overwrite a program that is running, so this rename
      // tells an engine that is not there from one that does not answer.
      try {
        fs.rename(paths.staged, paths.vendor);
        log("no engine is running; the new binary is in place for the next start");
        return 0;
      } catch { /* the file is in use: keep waiting */ }
    } else if (pidAlive(Number(engine.state?.pid)) && !mayStop(Number(engine.state.pid))) {
      alert(`engine pid ${engine.state.pid} runs as administrator and this swap does not; start it from an administrator PowerShell — engine untouched`);
      return 15;
    }
    if (decision.idle) {
      quietSince ??= clock();
      if (clock() - quietSince >= config.idleWindowMs) {
        // The staged file can change while the swap waits for hours: on
        // 2026-11-20 another process overwrote it with an unreviewed build.
        const now = fs.exists(paths.staged) ? fs.hash(paths.staged) : "missing";
        if (now !== stagedHash) {
          alert(`staged binary changed while waiting (now ${now}, staged ${stagedHash}) — NOT swapping; engine untouched`);
          return 13;
        }
        // Asked again after the hash: a call can start while 70 MB is read.
        const last = await look();
        if (last.decision.idle) {
          pid = Number(last.engine.state.pid);
          log(`idle: ${last.decision.reason}; quiet for ${clock() - quietSince}ms [${last.evidence}]; swapping pid=${pid}`);
          break;
        }
        quietSince = null;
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

  /** Stop `oldPid`, run `between`, start whatever binary is in place now. Returns the new pid, or 0. */
  const replaceProcess = async (oldPid, between) => {
    // The supervisor sees the death within ~130 ms. Without this reservation it
    // spawned a second engine (2026-12-19 01:00:23Z), the two raced for the
    // ports, and the survivor ran where nobody looked for it.
    try { config.reserveHandoff?.(); } catch (error) { log(`could not reserve the engine handoff (${why(error)})`); }
    try {
      if (pidAlive(oldPid)) await stopEngine(oldPid);
      const deadline = clock() + 10_000;
      while (pidAlive(oldPid) && clock() < deadline) await sleep(200);
      if (pidAlive(oldPid)) throw new Error("it did not exit in 10 s");
    } catch (error) {
      try { config.clearHandoff?.(); } catch { /* expires on its own */ }
      throw error;
    }
    if (between) {
      try {
        const said = await between();
        if (said) log(said);
      } catch (error) {
        alert(`the database was not shrunk (${why(error)}); it is as it was`);
      }
      if (!config.startEngine) try { config.clearHandoff?.(); } catch { /* expires on its own */ }
    }
    // Started here, not by the supervisor: its watch and backoff cost 6.4 s on
    // 2026-11-29, while the engine listens 0.25 s after it starts.
    try {
      const newPid = config.startEngine ? await config.startEngine() : 0;
      if (newPid) {
        log(`started engine pid=${newPid}`);
        config.writeHandoff?.(newPid);
      }
      return newPid;
    } catch (error) {
      log(`direct start failed (${why(error)}); the supervisor's respawn will start it`);
      try { config.clearHandoff?.(); } catch { /* expires on its own */ }
      return 0;
    }
  };
  const answersAs = async (notPid) => {
    const since = clock();
    while (clock() - since < config.respawnTimeoutMs) {
      await sleep(1_000);
      const { reachable, state } = await engineState();
      const now = reachable && state ? Number(state.pid) : 0;
      if (now && now !== notPid) return now;
    }
    return 0;
  };

  // The new binary goes in place BEFORE the stop: the respawn locks the file,
  // so replacing it afterwards failed with EPERM three times (2026-11-20/21).
  // A running program's file can be renamed aside.
  try {
    fs.rename(paths.vendor, paths.previous);
  } catch (error) {
    alert(`could not move the live binary aside (${why(error)}) — engine untouched`);
    return 12;
  }
  try {
    fs.rename(paths.staged, paths.vendor);
  } catch (error) {
    alert(`rename of the staged binary failed (${why(error)}); restoring the previous binary — engine untouched`);
    try { fs.rename(paths.previous, paths.vendor); } catch { /* nothing else to try */ }
    return 12;
  }
  let newPid;
  try {
    newPid = await replaceProcess(pid, config.whileStopped);
  } catch (error) {
    alert(`could not stop engine pid ${pid}: ${why(error)} — the new binary is in place and starts on the next respawn`);
    return 11;
  }
  const serving = await answersAs(pid);
  if (serving) {
    log(`the new engine answers as pid=${serving}`);
    for (const file of [paths.previous, paths.failed]) {
      try { if (fs.exists(file)) fs.remove(file); } catch { /* a leftover copy harms nothing */ }
    }
    try { await config.afterServing?.(); } catch (error) { alert(`could not remove the database from before the shrink (${why(error)})`); }
    return 0;
  }

  alert(`the new engine did not answer within ${config.respawnTimeoutMs}ms; putting the previous engine back`);
  try {
    fs.rename(paths.vendor, paths.failed);
    fs.rename(paths.previous, paths.vendor);
    // The same build served until now, so the build is not what failed.
    if (sameBuild) fs.remove(paths.failed);
  } catch (error) {
    alert(`could not put the previous engine back (${why(error)}); it is kept at ${paths.previous}`);
    return 3;
  }
  try {
    await replaceProcess(newPid, config.undoWhileStopped);
  } catch (error) {
    alert(`could not stop the engine that failed (pid ${newPid}): ${why(error)} — the previous one starts on the next respawn`);
    return 3;
  }
  const restored = await answersAs(newPid);
  if (restored) log(`the previous engine is back as pid=${restored}`);
  else alert("the previous engine is in place but does not answer yet; the supervisor owns it now");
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
    if (pidAlive(other) && other !== process.pid) {
      log(`another swap pid=${other} is running — exiting`);
      return;
    }
  }
  writeFileSync(paths.pidFile, String(process.pid), "utf8");
  process.on("exit", () => { try { unlinkSync(paths.pidFile); } catch { /* ok */ } });

  log("engine swap scheduler start");
  const env = process.env;
  const readJson = async (url) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  const bySupervisor = supervisorStartsEngine();
  if (bySupervisor) log("this swap runs as administrator; the supervisor will start the new engine without those rights");
  const shrink = process.argv.includes("--shrink-db") ? await databaseWork(env) : null;
  // s74: never process.exit() after a fetch (libuv assert on Node 24/Windows).
  process.exitCode = await runSwap({
    paths,
    log,
    alert,
    config: {
      graceMs: Number(env.FLASH_ENGINE_SWAP_GRACE_MS ?? 20_000),
      idleWindowMs: Number(env.FLASH_ENGINE_SWAP_IDLE_WINDOW_MS ?? 15_000),
      maxWaitMs: Number(env.FLASH_ENGINE_SWAP_MAX_WAIT_MS ?? 6 * 60 * 60 * 1000),
      pollMs: 1_000,
      respawnTimeoutMs: 60_000,
      // Exactly the way the supervisor starts it (§51b), output file included,
      // so a silent death leaves its panic or abort message behind.
      startEngine: bySupervisor ? null : async () => {
        const out = openSync(path.join(HERE, "engine-stderr.log"), "a");
        const child = spawn(paths.vendor, ["--autostart"], {
          cwd: HERE,
          windowsHide: true,
          stdio: ["ignore", out, out],
          env: { ...env, REVERSECURSOR_FLASH: "1" },
          detached: true,
        });
        child.on("error", (error) => log(`the engine could not be started: ${error?.message || error}`));
        child.unref();
        return child.pid || 0;
      },
      // Both expire, so a swap that dies here leaves the supervisor to respawn.
      reserveHandoff: shrink
        ? () => writeFileSync(HANDOFF, JSON.stringify({ pid: 0, reserved: true, by: process.pid, waitMs: SHRINK_LIMIT_MS, until: Date.now() + SHRINK_LIMIT_MS }))
        : bySupervisor ? null : () => writeFileSync(HANDOFF, JSON.stringify({ pid: 0, reserved: true, until: Date.now() + 20_000 })),
      writeHandoff: (pid) => writeFileSync(HANDOFF, JSON.stringify({ pid, until: Date.now() + 60_000 })),
      clearHandoff: () => { try { unlinkSync(HANDOFF); } catch { /* already gone */ } },
      ...shrink,
    },
    // The port is read every time: a restarted engine can bind another one.
    engineState: async () => {
      const state = await readJson(`${await engineServiceBase(env)}/__byok-api__/api/engine-state`);
      return { reachable: state !== null, state };
    },
    hostBusy: async () => {
      const body = await readJson(`http://127.0.0.1:${Number(env.FLASH_HOST_PORT) || 8766}/health`);
      if (!Array.isArray(body?.busy)) return { known: false, busy: [] };
      return {
        known: true,
        busy: body.busy.filter((row) => (row?.reasons || []).some((reason) => reason !== "turn-open")),
      };
    },
    stopEngine: (pid) => { process.kill(pid); },
    pidAlive,
    mayStop,
    clock: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    fs: {
      exists: existsSync,
      copy: copyFileSync,
      rename: renameSync,
      remove: unlinkSync,
      hash: sha256,
      isExecutable,
    },
  });
}

const SHRINK_LIMIT_MS = 5 * 60_000;
/** On 2026-12-23 something else kept the database open for more than 10 s. */
const DB_RELEASE_WAIT_MS = 45_000;

/** The shrink, its undo and its clean-up, for the engine's own database. */
async function databaseWork(env) {
  const { shrinkDatabase, undoShrink } = await import("./shrink-db.mjs");
  const file = engineDbPath(env);
  const gb = (bytes) => `${(bytes / 2 ** 30).toFixed(2)} GB`;
  return {
    whileStopped: () => {
      const started = Date.now();
      const { before, after } = shrinkDatabase(file, { waitMs: DB_RELEASE_WAIT_MS });
      return `database shrunk from ${gb(before)} to ${gb(after)} in ${Math.round((Date.now() - started) / 1000)}s`;
    },
    undoWhileStopped: () => (undoShrink(file) ? "the database from before the shrink is back" : ""),
    afterServing: () => { if (existsSync(`${file}.before-shrink`)) unlinkSync(`${file}.before-shrink`); },
  };
}

/**
 * A program started by an administrator can only be stopped by one. The engine
 * an elevated swap started on 2026-12-22 could be neither swapped from a normal
 * window nor restarted by the supervisor, which has no such rights. So an
 * elevated swap leaves the start to the supervisor: 6 s instead of 0.3 s.
 */
function supervisorStartsEngine() {
  let supervisor = 0;
  try { supervisor = Number(readFileSync(path.join(HERE, "flash-supervisor.pid"), "utf8").trim()); } catch { /* not running */ }
  if (!pidAlive(supervisor)) return false;
  const groups = spawnSync("whoami", ["/groups"], { encoding: "utf8", windowsHide: true });
  return /S-1-16-(12288|16384)\b/.test(groups.stdout || "");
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
