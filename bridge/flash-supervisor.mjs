/**
 * One process for the Flash switch.
 *
 * Owner 2026-10-22: one place to turn it on and off, and if it is on it
 * should be on when Cursor opens. Owner 2026-10-24: that place is the
 * extension, not a tray app and not a sign-in startup entry.
 *
 * This starts the slot and the proxy engine as hidden children. It does not
 * open a terminal and it does not open the byok window. The extension calls
 * `flash.ps1 ensure` on startup when the switch is on.
 *
 * Rejected: launching Cursor from a wrapper (the owner opens Cursor itself;
 * VS Code reads http.proxy at window start). Rejected: the byok "enable"
 * button, which closed Cursor with taskkill /T.
 */
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHostGuard } from "./slot-health.mjs";
import { acquireSupervisorLock, engineRestartDecision, restartDelay, nextAttempt } from "./supervisor-policy.mjs";
import { createSkillCapKeeper } from "./skill-cap-keeper.mjs";
import { writeSupervisorRev } from "./supervisor-rev.mjs";
import { ENGINE_HEALTH_PATH, createEnginePorts, findEnginePid, openEngineLog, probeEnginePid, startEngineWatchdog } from "./engine-health.mjs";
import { engineBoundPorts } from "./engine-port.mjs";
import { rotateLog } from "./log-rotate.mjs";
import { pidAlive } from "./pid-alive.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const flag = path.join(root, "flash.on");
const pidFile = path.join(root, "flash-supervisor.pid");
const logFile = path.join(root, "flash-supervisor.log");
const exe = path.join(root, "vendor", "cursor-byok", "cursor-byok-desktop.exe");
// §180: the engine is probed too. These are probe bounds, not
// patience: a serving engine answers its own /__byok-api__/healthz in ~1.5 ms,
// so 1.5 s is already a stalled process and 6 s is a settled verdict.
const ENGINE_PROBE_MS = 1500;
const ENGINE_CONFIRM_MS = 6000;
const ENGINE_PROBE_INTERVAL_MS = 5000;
// §180c: a wedge stop hands the engine back to `onDead` (the only respawn
// path). This is how long a normal kill gets to land inside that same tick,
// and how long a survivor gets before the one escalation.
const ENGINE_STOP_WAIT_MS = 2000;
const ENGINE_STOP_TIMEOUT_MS = 15000;
// §180c: a pid this supervisor just started gets this long to open its DB and
// bind before a failed probe counts. With the respawn fixed, a false wedge on
// a cold start would be a real restart loop; a death inside the window is
// still reported at once. An adopted pid was already serving when we found it,
// so it gets none of this.
const ENGINE_STARTUP_GRACE_MS = 30000;
// Written by the engine swap with the pid it started, so the supervisor
// adopts that engine instead of spawning a second one (see
// respawnEngineAfterDeath). Expires so a stale file never pins a dead pid.
const ENGINE_HANDOFF_PATH = path.join(root, "engine-handoff.json");
// §180d: the engine's ports do not change while it serves, so the probe tick
// must not run netstat. Read them at adoption and again only after a failed
// probe.
const enginePorts = createEnginePorts();
const slot = path.join(root, "provider-host.mjs");
const slotLog = path.join(root, "flash-slot.log");

if (!existsSync(flag)) {
  console.log("flash.on is absent; supervisor exiting");
  process.exit(0);
}

function log(message) {
  try { appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`); } catch {}
}


// Singleton (owner 2026-10-28). `flash.ps1 ensure` starts a supervisor when
// the slot is unhealthy even if one is alive; two copies fought for the ports.
// The lock check runs BEFORE the pid file is written, so a copy that steps
// aside never overwrites the live supervisor's pid with its own dead one.
// A port held by anything that is not a live Flash supervisor never blocks
// startup: Flash coming up beats the lock.
const lock = await acquireSupervisorLock();
if (!lock.held && lock.other && lock.other !== process.pid && pidAlive(lock.other)) {
  log(`supervisor ${process.pid} not started: supervisor ${lock.other} already running`);
  process.exit(0);
}
if (!lock.held) log(`supervisor lock unavailable (${lock.foreign ? "port used by another program" : "holder gone"}); starting anyway`);

writeFileSync(pidFile, String(process.pid));
// §74d: record which code this supervisor runs, so the panel can say when the
// files on disk are newer than the running process (supervisor-rev.mjs).
writeSupervisorRev(root);

const children = new Set();
let stopping = false;
let slotChild = null;
let slotStartedAt = 0;
let slotRestarting = false;
// Per child: restart attempt count and when the current copy started.
const restarts = new Map();

// §56 2026-11-01 — Slot adoption support (symmetric to §51/§51b for engine).
//
// With the host's pid file + supervisor-liveness watchdog, the host can
// survive supervisor exit if we spawn it detached. Supervisor restart gap:
// host side ~4s → ~0s when adoption fires.
let adoptedSlotPid = null;
let adoptedSlotWatcher = null;
let startSlotInFlight = false; // reentry guard against double-spawn
// §74: pid of the slot this supervisor spawned (its exit handler owns restarts).
let ownSlotPid = null;
const HOST_PID_FILE = path.join(root, "provider-host.pid");

async function probeSlotHealthShape() {
  // Returns true if port 8766 /health answers with our expected JSON shape
  // (revision + occupant). Short timeout: adoption shouldn't block boot.
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch("http://127.0.0.1:8766/health", { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const body = await res.json();
    return !!(body && body.ok === true && typeof body.revision === "string" && body.occupant);
  } catch { return false; }
}

async function tryAdoptSlot() {
  if (!existsSync(HOST_PID_FILE)) return null;
  let pid;
  try {
    pid = Number(readFileSync(HOST_PID_FILE, "utf8").trim());
  } catch { return null; }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!pidAlive(pid)) return null;
  // Cross-check: the pid file alone could be stale. Also require /health
  // to answer with our shape. A random process holding :8766 that happens
  // to match the pid file wouldn't satisfy both.
  if (!(await probeSlotHealthShape())) return null;
  return pid;
}

function watchAdoptedSlot(pid) {
  if (adoptedSlotWatcher) {
    clearInterval(adoptedSlotWatcher);
    adoptedSlotWatcher = null;
  }
  adoptedSlotWatcher = setInterval(() => {
    try {
      process.kill(pid, 0);
      return; // alive
    } catch (error) {
      if (error && error.code === "EPERM") return; // alive, no rights
      // ESRCH or anything else: adopted slot gone.
      clearInterval(adoptedSlotWatcher);
      adoptedSlotWatcher = null;
      adoptedSlotPid = null;
      if (stopping || !existsSync(flag)) return;
      // §74: a slot THIS supervisor spawned also has an exit handler that
      // schedules the restart with backoff. Restarting here too spawned a
      // second slot within the same second (log 2026-11-07 14:10:56-14:11:03:
      // 4528, 34008, 12156 for one death; the extras died on :8766).
      if (pid === ownSlotPid) {
        log(`§74 own slot pid ${pid} died; its exit handler restarts it`);
        return;
      }
      log(`§56 adopted slot pid ${pid} died; respawning`);
      startSlot();
    }
  }, 2000);
}

function startSlot() {
  // §56: try adoption first. If an existing slot process from a prior
  // supervisor is still alive and serving /health, watch it instead of
  // spawning. Async because we need to probe HTTP; wrap in void IIFE so
  // startup sequence doesn't block.
  //
  // Reentry guard: startSlot can be called from bootstrap, child.on("exit"),
  // watchdog ESRCH, and the supervisor's checkSlotHealth restart path.
  // Two concurrent calls would race on tryAdoptSlot and spawn twice,
  // causing an :8766 bind collision. The guard clears only after the
  // async body completes (success or thrown).
  if (startSlotInFlight) return;
  startSlotInFlight = true;
  (async () => {
    const adoptPid = await tryAdoptSlot();
    if (adoptPid) {
      adoptedSlotPid = adoptPid;
      slotStartedAt = Date.now();
      hostGuard.started({ serving: true });
      log(`§56 adopted existing slot pid=${adoptPid} on :8766`);
      watchAdoptedSlot(adoptPid);
      return;
    }
    const env = { ...process.env };
    env.NODE_PATH = path.join(process.env.APPDATA || "", "npm", "node_modules");
    slotStartedAt = Date.now();
    hostGuard.started();
    // §58 2026-11-01 — Owner-reported: "every time I send a prompt into the
    // chat or you start your own session, like 6-7 terminals launch and
    // close." Root cause: §56b's `stdio: ["ignore", "pipe", "pipe"]` combined
    // with `detached: true` makes Windows create a cmd.exe wrapper for each
    // pipe, which flashes a console window even with `windowsHide: true`.
    // The pipe wrappers get recreated when the supervisor interacts with
    // them (reading data chunks on prompt arrival triggers window flashes).
    //
    // Fix: switch detached slot stdio to "ignore". The slot's §56
    // stderr-to-file dual-write (the old slot (removed)) already appends every stderr
    // chunk to flash-slot.log directly via appendFileSync, so we don't lose
    // log data. The §43 rotation path that used to fire inline on pipe-data
    // now falls back to the supervisor-startup size check (line 75) which
    // triggers on next cycle; slots cycle every few days in practice so
    // this is adequate. If weeks-long slot uptime becomes common, add a
    // periodic statSync check here (not shipped — unknown-use-case).
    const child = spawn(process.execPath, [slot], {
      cwd: root,
      windowsHide: true,
      stdio: "ignore", // §58: no pipes → no cmd.exe wrappers → no window flash
      env,
      detached: true, // §51b: escape Windows Job Object; survive supervisor exit
    });
    child.unref();
    children.add(child);
    slotChild = child;
    ownSlotPid = child.pid; // §74: see watchAdoptedSlot
    const spawnTime = Date.now();
    // §58c 2026-11-01 — Attach exit/restart machinery with crash-loop guard.
    // Owner reported 6-7 terminals flashing per prompt → investigation showed
    // the slot was in a 2600+ restart loop. Each cycle: dying slot's pid-file
    // overwrite + cleanup corrupted the adoption marker, so the next spawn
    // couldn't adopt → spawned fresh → EADDRINUSE → died → cycle.
    //
    // §58c breaks the loop at the supervisor side: if the slot exits within
    // 2 seconds of spawn (short-circuit meaning port bind failed or module
    // crashed on load), do NOT schedule an immediate restart. Instead wait
    // 60 seconds and re-try via startSlot (which attempts adoption first).
    // That gives time for the LIVE adopted slot to be found by tryAdoptSlot
    // instead of racing it to the port.
    child.on("exit", (code) => {
      children.delete(child);
      if (slotChild === child) {
        slotChild = null;
        slotRestarting = false;
      }
      if (stopping || !existsSync(flag)) return;
      const aliveMs = Date.now() - spawnTime;
      const quickDeath = aliveMs < 2000;
      const attempt = nextAttempt(restarts.get("slot"), Date.now() - slotStartedAt);
      restarts.set("slot", attempt);
      // On quick death (likely EADDRINUSE) force a long delay to let the live
      // slot be found by tryAdoptSlot. On normal death honor the backoff.
      const delay = quickDeath ? 60_000 : restartDelay(attempt);
      log(`slot exited ${code} after ${aliveMs}ms; restart ${attempt} in ${Math.round(delay / 1000)}s${quickDeath ? " (quick-death: assuming port collision, long delay)" : ""}`);
      setTimeout(() => {
        if (!stopping && existsSync(flag)) startSlot();
      }, delay);
    });
    log(`§56b spawned detached slot pid=${child.pid} (watchdog + survives supervisor restart)`);
    // Treat our own fresh spawn the same as adoption — watchdog manages it
    // so next restart can adopt without racing against startChild's exit
    // handler.
    adoptedSlotPid = child.pid;
    watchAdoptedSlot(child.pid);
  })()
    .catch((e) => log(`startSlot error: ${e?.message || e}`))
    .finally(() => { startSlotInFlight = false; });
}

// The engine outlives this supervisor: it is spawned detached, and shutdown()
// leaves it running. A new supervisor finds it on the ports the engine recorded
// and watches it, so a supervisor restart never touches a chat.
let adoptedEnginePid = null;
let adoptedEngineWatcher = null;

/**
 * §180 2026-11-18: this used to be `process.kill(pid, 0)` alone, which says
 * "alive" for an engine that holds its listening socket and serves nothing.
 * Engine 69344 sat like that from 20:12:04Z (0% CPU, no log line, no WAL
 * growth, :54370 accepting nothing) and the supervisor watched it for 13
 * minutes while every chat showed "reconnecting..". Now the engine must answer
 * its own health route, and the same pid is stopped so `startEngine` respawns.
 *
 * §180c: "so startEngine respawns" was the part that was missing. The stop is
 * only half of a restart; the other half is the death report that runs
 * `startEngine`, and the watchdog now owns that (see `startEngineWatchdog`).
 * `force` is the one escalation after a stop that did not take: a wedged
 * engine keeps its socket in some kernel states, so the second attempt is a
 * hard terminate. It is never a loop — the watchdog allows one.
 */
function stopWedgedEngine(pid, { force = false } = {}) {
  log(
    `ALERT engine pid ${pid} is alive but answered nothing on ${ENGINE_HEALTH_PATH} for ${ENGINE_CONFIRM_MS}ms; ` +
      `${force ? "forcing it to stop after the plain stop did not take" : "restarting it"} ` +
      "(a wedged engine keeps its listening socket and serves no turn)",
  );
  try {
    // On Windows a signal is TerminateProcess either way; `kill` is what the
    // §51 path used and what the wedge on 11-18 responded to.
    process.kill(pid);
  } catch (error) {
    log(`${force ? "forced stop" : "wedge restart"} of engine pid ${pid} failed: ${error?.message || error}`);
  }
}

/**
 * The engine's respawn now uses the same policy the slot has run on since
 * §58c: 2 s, 4 s, 8 s … capped at 60 s, and a run of 60 s resets the count.
 *
 * §180c made this necessary rather than optional. Before it, `onDead` ran only
 * for an engine that was already gone and nothing else respawned it, so a
 * spawn that could not start was one dead process. Now that the wedge path
 * really respawns, an engine that dies on start (a locked DB, a missing
 * binary, an :54370 collision) would be respawned with no delay, forever —
 * the §58c crash-loop, one level up. A pid we spawned and kept alive past
 * `STABLE_MS` counts as healthy, so its next death still comes back in 2 s.
 */
function respawnEngineAfterDeath(startedAt, waitedSince = 0) {
  // A planned swap starts the new engine itself and names its pid in a
  // handoff file (and reserves the restart before it stops the old one); see
  // `engineRestartDecision` in supervisor-policy.mjs for the measured races.
  const handoff = readEngineHandoff();
  const since = waitedSince || Date.now();
  const decision = engineRestartDecision({ handoff, pidAlive, waitedMs: Date.now() - since });
  if (decision.action === "adopt") {
    clearEngineHandoff();
    adoptedEnginePid = decision.pid;
    log(`adopted swap-started engine pid=${decision.pid} (handoff file)`);
    watchAdoptedEngine(decision.pid, { graceMs: ENGINE_STARTUP_GRACE_MS });
    return;
  }
  if (decision.action === "wait") {
    if (!waitedSince) log("a swap reserved the engine restart; waiting for it to name the new engine");
    setTimeout(() => {
      if (stopping || !existsSync(flag) || adoptedEnginePid) return;
      respawnEngineAfterDeath(startedAt, since);
    }, 100).unref?.();
    return;
  }
  if (decision.gaveUpOnReservation) {
    log("the swap never named its engine; respawning");
    clearEngineHandoff();
  }
  const attempt = nextAttempt(restarts.get("engine"), Date.now() - startedAt);
  restarts.set("engine", attempt);
  const delay = restartDelay(attempt);
  log(`engine restart ${attempt} in ${Math.round(delay / 1000)}s`);
  setTimeout(() => {
    if (!stopping && existsSync(flag)) startEngine();
  }, delay).unref?.();
}

/** The engine a planned swap just started (or reserved), if the handoff is still fresh. */
function readEngineHandoff() {
  try {
    const data = JSON.parse(readFileSync(ENGINE_HANDOFF_PATH, "utf8"));
    if (Date.now() > Number(data?.until || 0)) return null;
    const pid = Number(data?.pid) || 0;
    if (pid) return { pid, reserved: false };
    return data?.reserved === true
      ? { pid: 0, reserved: true, by: Number(data.by) || 0, waitMs: Number(data.waitMs) || 0 }
      : null;
  } catch {
    return null;
  }
}

function clearEngineHandoff() {
  try {
    unlinkSync(ENGINE_HANDOFF_PATH);
  } catch {
    /* already gone */
  }
}

function watchAdoptedEngine(pid, { graceMs = 0 } = {}) {
  if (adoptedEngineWatcher) {
    adoptedEngineWatcher.stop();
    adoptedEngineWatcher = null;
  }
  const watchedAt = Date.now();
  // §180d: one cached port reader per engine, so the tick that says "serving"
  // spawns nothing. A new pid starts with a clean cache.
  enginePorts.forget();
  adoptedEngineWatcher = startEngineWatchdog({
    pid,
    isAlive: () => pidAlive(pid),
    probe: ({ confirm } = {}) =>
      probeEnginePid(pid, {
        timeoutMs: confirm ? ENGINE_CONFIRM_MS : ENGINE_PROBE_MS,
        listPorts: (target, options) => enginePorts.get(target, options),
      }),
    stopEngine: stopWedgedEngine,
    shouldRun: () => !stopping && existsSync(flag) && adoptedEnginePid === pid,
    onDead: () => {
      // ESRCH or anything else: the engine is gone. Its respawn is ours, and
      // this is the ONLY place that respawns an engine (§180c: a wedge stops
      // the pid, then arrives here when it is really gone).
      adoptedEngineWatcher?.stop();
      adoptedEngineWatcher = null;
      adoptedEnginePid = null;
      enginePorts.forget();
      if (stopping || !existsSync(flag)) return;
      log(`§51 engine pid ${pid} died; respawning`);
      respawnEngineAfterDeath(watchedAt);
    },
    log,
    intervalMs: ENGINE_PROBE_INTERVAL_MS,
    stopWaitMs: ENGINE_STOP_WAIT_MS,
    stopTimeoutMs: ENGINE_STOP_TIMEOUT_MS,
    graceMs,
  });
}

let engineStarting = false;

/** Watch the engine that is already running, or start one. */
async function startEngine() {
  if (engineStarting || adoptedEnginePid) return;
  engineStarting = true;
  const startedAt = Date.now();
  try {
    const running = await findEnginePid(Object.values(await engineBoundPorts()));
    if (stopping || !existsSync(flag)) return;
    if (running) {
      adoptedEnginePid = running;
      log(`§51 adopted existing engine pid=${running}`);
      watchAdoptedEngine(running);
      return;
    }
    // Detached: Windows ends every child in Node's job object with its parent.
    const out = openEngineLog(root);
    const child = spawn(exe, ["--autostart"], {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, REVERSECURSOR_FLASH: "1" },
      detached: true,
    });
    closeSync(out);
    child.on("error", (error) => log(`the engine could not be started: ${error?.message || error}`));
    child.unref();
    if (!child.pid) {
      respawnEngineAfterDeath(startedAt);
      return;
    }
    adoptedEnginePid = child.pid;
    log(`§51b spawned detached engine pid=${child.pid} (survives a supervisor restart)`);
    watchAdoptedEngine(child.pid, { graceMs: ENGINE_STARTUP_GRACE_MS });
  } catch (error) {
    log(`startEngine error: ${error?.message || error}`);
    respawnEngineAfterDeath(startedAt);
  } finally {
    engineStarting = false;
  }
}

const hostGuard = createHostGuard({
  log,
  // A host this supervisor spawned has an exit handler and an adopted one has a
  // watcher; either starts the next host once this one is gone.
  restart() {
    const pid = slotChild?.pid || adoptedSlotPid;
    if (!pid) return;
    slotRestarting = true;
    setTimeout(() => { slotRestarting = false; }, 10_000).unref?.();
    try { process.kill(pid); } catch (error) { log(`could not stop provider host pid ${pid}: ${error?.message || error}`); }
  },
});

async function checkSlotHealth() {
  if (stopping || !existsSync(flag) || slotRestarting || !(slotChild || adoptedSlotPid)) return;
  // The host opens this file per line, so it can be moved aside at any moment.
  rotateLog(slotLog, { maxBytes: 10 * 1024 * 1024, keep: 3 });
  await hostGuard.check();
}

// §67d: the skill-description-cap watcher belongs to Flash (owner: "why
// isn't it apart of flash?"), not to a logon task. Its own child goes in
// `children`, so Flash off takes it down with everything else.
const skillCap = createSkillCapKeeper({
  root,
  log,
  onChild: (c) => {
    children.add(c);
    c.on("exit", () => children.delete(c));
  },
});

function shutdown() {
  stopping = true;
  // 2026-11-18: this used to log nothing. Supervisor 64016 (started
  // 2026-11-17T05:35:16Z) then left no line at all and the next line in this
  // file is a different supervisor 32 hours later, so a clean `flash.ps1 off`
  // and a killed process looked identical, and the provider host it had
  // adopted ran on with nobody to respawn it. Say which one it was.
  log(`supervisor ${process.pid} shutting down (signal/switch; adopted children are left to the next supervisor)`);
  try { skillCap.stop(); } catch {}
  // §51: tear down the adopted-engine watcher but do NOT kill the engine.
  // Its lifetime belongs to the next supervisor instance.
  if (adoptedEngineWatcher) {
    adoptedEngineWatcher.stop();
    adoptedEngineWatcher = null;
  }
  // §56: tear down the adopted-slot watcher. The slot pid is NOT in the
  // `children` Set (detached spawn didn't go through startChild's add), so
  // the loop below won't touch it. Slot lifetime belongs to the next
  // supervisor instance.
  if (adoptedSlotWatcher) {
    clearInterval(adoptedSlotWatcher);
    adoptedSlotWatcher = null;
  }
  for (const child of children) {
    try {
      child.kill();
    } catch {}
  }
  try {
    if (existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
      unlinkSync(pidFile);
    }
  } catch {}
  try { lock.release?.(); } catch {}
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

startSlot();
startEngine();
log(`flash supervisor ${process.pid} started`);
skillCap.tick();
setInterval(() => {
  if (!existsSync(flag)) shutdown();
  void checkSlotHealth();
  // After the slot check, and never throws (keeper catches everything).
  if (!stopping) skillCap.tick();
}, 5000);
