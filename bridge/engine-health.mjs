import { execFile } from "node:child_process";
import { openSync } from "node:fs";
import path from "node:path";
import { engineServicePort } from "./engine-port.mjs";
import { rotateLog } from "./log-rotate.mjs";
import { getJson } from "./slot-health.mjs";

/**
 * §180 2026-11-18 — the engine's own answer, not the fact that it exists.
 *
 * The supervisor's engine guard (§51) asked `process.kill(pid, 0)`, which is
 * true for a process that is alive and doing nothing. On 2026-11-18 that was
 * the whole outage: cursor-byok-desktop pid 69344 held :54370 and :55613
 * LISTENING, sat at 0% CPU for 5 s across 32 threads, and stopped writing its
 * log and its WAL at 20:12:04Z. Windows still completes the TCP handshake for
 * a listener whose process never calls accept(), so even a socket connect
 * says "up". Every Cursor request hung instead of failing, the chat showed
 * "reconnecting..", and nothing respawned the engine until it was killed by
 * hand 13 minutes later.
 *
 * An HTTP answer is the only evidence that the runtime is still polling:
 * this probe reads the engine's own `/__byok-api__/healthz` on the cursor
 * server (answered 204 in ~1.5 ms by a healthy process). Any status under 500
 * counts as serving; a wedged process never answers at all.
 *
 * §180c 2026-11-18 — the stop must hand the engine back to the respawn path.
 * §180 shipped the stop and forgot the hand-off: after the confirmation probe
 * failed it set `stopped = true` before calling `stopEngine`, so every later
 * tick returned at the top of `tick` and `isAlive()` was never read again. The
 * supervisor respawns only inside `onDead`, so a wedged engine was killed and
 * Flash was left with NO engine at all — worse than the wedge, since a wedged
 * engine at least completes a TCP handshake. A stop is now a state of its own:
 * the watchdog keeps watching liveness, reports the death exactly once through
 * `onDead` (which is the supervisor's only respawn path), and gives the kill a
 * bounded wait. If the process survives that wait it escalates ONE forced stop
 * and logs an ALERT; if it survives that too, it stops killing and only
 * watches. It never kills in a loop and never reports a death for a live pid,
 * so a respawn cannot run beside a pid that still owns the DB and the port.
 *
 * §180d 2026-11-18 — the probe tick must not block the supervisor. Port
 * discovery was `execSync("netstat ...")` inside a 5 s interval: up to 2 s of
 * child-process time on the supervisor's only thread, every tick, while its
 * own health checks and log writes waited. AGENTS.md forbids synchronous child
 * processes (`execFileSync`/`spawnSync` froze every chat for seconds in the
 * host, §74b/§74d); the supervisor is the same single-threaded shape, and the
 * owner sees the same stutter. netstat is asynchronous here with a hard
 * deadline, and the ports are cached at adoption and re-read only after a
 * failed probe.
 */
export const ENGINE_HEALTH_PATH = "/__byok-api__/healthz";
const NETSTAT_TIMEOUT_MS = 2000;

/**
 * Resolve after `ms`. Deliberately NOT unref'd: the watchdog's own bounded
 * wait is the only thing keeping the supervisor alive at that moment, and an
 * unref'd timer lets Node exit with the wait unresolved.
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * `netstat -ano -p TCP`, asynchronously, and never longer than its deadline.
 *
 * `exec` is injectable so a proof drives the timing without spawning a child.
 * The internal deadline matters because a child that never calls back (a
 * killed netstat, a wedged `execFile` callback) must not leave the caller's
 * probe pending forever: a stranded probe would disable recovery, which is the
 * failure §180 exists to prevent.
 */
export function runNetstat({ timeoutMs = NETSTAT_TIMEOUT_MS, exec = execFile } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(String(text || ""));
    };
    const deadline = setTimeout(() => finish(""), timeoutMs + 250);
    try {
      exec(
        "netstat",
        ["-ano", "-p", "TCP"],
        { encoding: "utf8", windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => finish(error ? "" : stdout),
      );
    } catch {
      finish("");
    }
  });
}

/**
 * Every listening socket in a recorded netstat table.
 *
 * Pure, so a proof drives it with the exact text Windows prints.
 * "  TCP    127.0.0.1:54370        0.0.0.0:0              LISTENING       47532"
 * A listener is known by its empty remote address: Windows translates the
 * state word, so matching LISTENING finds nothing on a German or French PC.
 */
export function parseListeners(table) {
  const rows = [];
  for (const line of String(table || "").split(/\r?\n/)) {
    const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s.*\s(\d+)\s*$/);
    if (match) rows.push({ port: Number(match[1]), pid: Number(match[2]) });
  }
  return rows;
}

/** The ports one pid is listening on in a recorded netstat table. */
export function parseListeningPorts(table, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  return parseListeners(table).filter((row) => row.pid === pid).map((row) => row.port);
}

/**
 * The ports one pid is LISTENING on, straight from netstat: no HTTP, no guess.
 *
 * Always a promise (never a synchronous child process, §180d). `run` is
 * injectable so a proof drives the parser with recorded netstat text and never
 * spawns anything. Any failure is [] — not a verdict about the engine.
 */
export async function listListeningPorts(pid, { run = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  let out = "";
  try {
    out = await (typeof run === "function" ? run() : runNetstat());
  } catch {
    return [];
  }
  return parseListeningPorts(out, pid);
}

/** Image name of a live process ("node.exe"), or "" when it is gone. */
export function processName(pid, { exec = execFile } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve("");
  return new Promise((resolve) => {
    exec(
      "tasklist",
      ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
      (error, stdout) => {
        const match = String(stdout || "").match(/^"([^"]+)","(\d+)"/m);
        resolve(!error && match && Number(match[2]) === pid ? match[1] : "");
      },
    );
  });
}

/**
 * The engine that is already listening on one of `ports`, or 0.
 *
 * The lookup used to ask for 54370 only. The engine takes another port when
 * that one is busy, so after a supervisor restart the live engine on 60579 was
 * not found, nothing watched it, and a second one was started beside it.
 */
export async function findEnginePid(ports, { run = runNetstat, nameOf = processName } = {}) {
  const owners = new Set(parseListeners(await run()).filter((row) => ports.includes(row.port)).map((row) => row.pid));
  for (const pid of owners) {
    if (/^cursor-byok-desktop(\.exe)?$/i.test(await nameOf(pid))) return pid;
  }
  return 0;
}

/**
 * The file the engine's own output goes to, opened for appending. It keeps the
 * panic or abort message of a silent death (two on 2026-11-29). One older file
 * is kept; without a limit it reached 440 MB in 23 days.
 */
export function openEngineLog(dir) {
  const file = path.join(dir, "engine-stderr.log");
  rotateLog(file, { maxBytes: 50 * 1024 * 1024, keep: 1 });
  return openSync(file, "a");
}

/**
 * Remember the ports the engine was last seen listening on.
 *
 * A serving engine does not change its ports, and the probe runs every 5 s, so
 * the common tick must spawn nothing at all: the list is read once and re-read
 * only on a failed probe (`{ refresh: true }`) — the moment a restarted engine
 * could have picked a different ephemeral port (`app.rs`
 * `bind_service_listener` falls back to one when the requested port is taken).
 * A failed read keeps the last known list; an empty answer is never remembered
 * as the truth, and refreshes are rate-limited so a long outage cannot turn
 * into a netstat every tick.
 */
export function createEnginePorts({ list = listListeningPorts, ttlMs = 10 * 60_000, minRefreshMs = 3000, now = () => Date.now() } = {}) {
  let known = [];
  let readAt = 0;
  let reads = 0;
  return {
    known: () => known.slice(),
    reads: () => reads,
    forget() {
      known = [];
      readAt = 0;
    },
    async get(pid, { refresh = false } = {}) {
      const age = now() - readAt;
      const fresh = known.length > 0 && age < ttlMs;
      if (fresh && !refresh) return known.slice();
      if (fresh && age < minRefreshMs) return known.slice();
      reads += 1;
      let next = [];
      try { next = (await list(pid)) || []; } catch { next = []; }
      if (next.length) {
        known = next.slice();
        readAt = now();
        return known.slice();
      }
      return known.slice();
    },
  };
}

export async function probeEngineHealth(timeoutMs, port) {
  const answer = await getJson(`http://127.0.0.1:${port}${ENGINE_HEALTH_PATH}`, timeoutMs, 4096);
  return answer.status > 0 && answer.status < 500;
}

/**
 * Probe the ports this pid actually listens on, not a remembered one.
 *
 * The engine binds its cursor server on a persisted port, so a watchdog keyed
 * to one number could decide a healthy engine is wedged and restart it in a
 * loop — a worse failure than the one this fixes. `listPorts(pid, { refresh })`
 * is injected: the supervisor passes the cached reader above, and the proof
 * supplies fakes.
 *
 * Serving means ANY of the pid's own ports answers its health route under 500.
 * The Cursor-facing proxy port answers 502 for unknown paths, so it can never
 * be the only evidence.
 *
 * A failed first pass re-reads the port list once before the verdict: a cache
 * that is merely stale must not cost a healthy engine its life, and a failed
 * probe is the only moment a second netstat is worth spending.
 */
export async function probeEnginePid(pid, { timeoutMs = 1500, listPorts = null, fallbackPort = 0 } = {}) {
  const ask = async (options) => {
    let ports = [];
    try {
      ports = typeof listPorts === "function" ? (await listPorts(pid, options)) || [] : [];
    } catch {
      ports = [];
    }
    // No discovery (netstat failed, or the engine has not bound yet): ask the
    // port the engine recorded rather than calling a healthy engine dead.
    for (const port of ports.length ? ports : [fallbackPort || (await engineServicePort())]) {
      if (await probeEngineHealth(timeoutMs, port)) return true;
    }
    return false;
  };
  if (await ask({ refresh: false })) return true;
  if (typeof listPorts !== "function") return false;
  return ask({ refresh: true });
}

/**
 * Watch one engine pid for both ways it can stop serving.
 *
 * - dead: `isAlive()` false (EPERM counts as alive). Reported once through
 *   `onDead`; the respawn belongs to the supervisor, which owns the binary.
 * - wedged: alive, but its own health route does not answer. Three bounded
 *   probes, then one longer confirmation, then `stopEngine(pid)`. The
 *   confirmation is the same shape as the slot check: a busy engine answers in
 *   milliseconds, so a probe that cannot answer in 6 s is not doing work.
 * - stopped (§180c): `stopEngine` was called. The watchdog now watches
 *   liveness only — no more probes, no second kill — and reports the death
 *   exactly once through `onDead` when the pid is actually gone, which is the
 *   supervisor's respawn. The tick that asks for the stop also waits up to
 *   `stopWaitMs` for the kill to land, so a normal kill is respawned without a
 *   5 s hole. A pid that is still alive after `stopTimeoutMs` gets ONE forced
 *   stop and an ALERT; one that survives that too gets a final ALERT and is
 *   only watched from then on (never killed in a loop, never respawned beside).
 *
 * `shouldRun()` (supervisor not shutting down, `flash.on` present) gates every
 * tick, including the death report: a supervisor on its way out, or a Flash
 * that is switched off, must not respawn anything.
 *
 * `graceMs` is the startup window of a pid the supervisor just spawned (or
 * adopted seconds ago). During it only liveness is checked: a cold engine
 * reopening a multi-GB DB is alive and not answering yet, and three 1.5 s
 * probes plus a 6 s confirmation is about 20 s — with the respawn above, a
 * false kill there would now become a real restart loop instead of one dead
 * process. A death during the grace is still reported immediately.
 *
 * Every probe is a promise that always settles (see `getJson`), and `tick` is
 * re-entrancy guarded, so one stranded probe cannot disable recovery.
 */
export function startEngineWatchdog({
  pid,
  isAlive,
  probe,
  stopEngine,
  forceStopEngine = null,
  onDead = () => {},
  shouldRun = () => true,
  log = () => {},
  intervalMs = 5000,
  failuresBeforeStop = 3,
  stopTimeoutMs = 15_000,
  stopWaitMs = 2000,
  graceMs = 0,
  autostart = true,
  deathCheckMs = 500,
}) {
  const startedAt = Date.now();
  let failures = 0;
  let running = false;
  let halted = false; // stop() was called: this watchdog is finished
  let stopRequested = false;
  let stopAt = 0;
  let escalated = false;
  let gaveUp = false;
  let reportedDead = false;
  let timer = null;
  let deathTimer = null;

  /** The death, exactly once, and only while this watchdog is supposed to act. */
  function reportDead(reason) {
    if (reportedDead) return false;
    if (!shouldRun()) return false;
    reportedDead = true;
    log(reason);
    try { onDead(); } catch (error) { log(`engine pid ${pid} death handler failed: ${error?.message || error}`); }
    return true;
  }

  /**
   * Give the kill a moment inside the tick that asked for it.
   *
   * The §51 path respawned a dead engine within 120 ms; waiting for the next
   * 5 s tick would put that delay in front of every chat. Bounded by
   * `stopWaitMs` and by the pid actually going away.
   */
  async function waitForStop() {
    if (stopWaitMs <= 0) return;
    const deadline = Date.now() + stopWaitMs;
    while (Date.now() < deadline) {
      if (!isAlive()) {
        reportDead(`engine pid ${pid} is gone ${Date.now() - stopAt}ms after the wedge stop; reporting the death so it is respawned`);
        return;
      }
      await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
    }
  }

  async function tick() {
    if (halted || running) return;
    running = true;
    try {
      if (!shouldRun()) return;
      if (!isAlive()) {
        reportDead(
          stopRequested
            ? `engine pid ${pid} is gone ${Date.now() - stopAt}ms after the wedge stop; reporting the death so it is respawned`
            : `engine pid ${pid} is gone; reporting the death so it is respawned`,
        );
        return;
      }
      if (stopRequested) {
        if (gaveUp) return; // alive after two attempts: only the death is reported now
        const waited = Date.now() - stopAt;
        if (!escalated) {
          if (waited < stopTimeoutMs) return;
          escalated = true;
          stopAt = Date.now();
          log(
            `ALERT engine pid ${pid} is still alive ${waited}ms after the wedge stop; escalating once to a forced stop ` +
              "(it holds :54370 and the engine DB, so a respawn now would run two engines)",
          );
          try {
            (forceStopEngine || stopEngine)(pid, { force: true });
          } catch (error) {
            log(`forced stop of engine pid ${pid} failed: ${error?.message || error}`);
          }
          await waitForStop();
          return;
        }
        if (Date.now() - stopAt < stopTimeoutMs) return;
        gaveUp = true;
        log(
          `ALERT engine pid ${pid} survived the forced stop too (${waited}ms); not stopping it again — ` +
            "it will be respawned only if it exits",
        );
        return;
      }
      if (graceMs > 0 && Date.now() - startedAt < graceMs) return;
      if (await probe({ confirm: false })) {
        if (failures > 0) log(`engine pid ${pid} is serving again after ${failures} failed probe(s)`);
        failures = 0;
        return;
      }
      failures += 1;
      const last = failures >= failuresBeforeStop;
      log(
        `engine pid ${pid} is alive but did not answer ${ENGINE_HEALTH_PATH} (${failures}/${failuresBeforeStop})` +
          (last ? "; confirming before restarting it" : ""),
      );
      if (!last) return;
      // One longer probe before cutting the process: a slow engine keeps its turn.
      if (await probe({ confirm: true })) {
        log(`engine pid ${pid} answered the confirmation probe; leaving it running`);
        failures = 0;
        return;
      }
      failures = 0;
      stopRequested = true;
      stopAt = Date.now();
      try { stopEngine(pid); } catch (error) { log(`engine pid ${pid} stop failed: ${error?.message || error}`); }
      await waitForStop();
    } finally {
      running = false;
    }
  }

  if (autostart) {
    timer = setInterval(() => { void tick(); }, intervalMs);
    timer.unref?.();
    // A dead pid is cheap to see, and Cursor's own retry gives up ~4 s after a
    // dropped stream (measured 2026-11-29 10:54Z: retries at +0.2 s and +4.4 s,
    // then "Agent stopped retrying"). Waiting for the 5 s probe tick to notice
    // a crash put the respawn after that window, so the death alone is checked
    // every `deathCheckMs`; the HTTP probe keeps its own slower cadence.
    if (deathCheckMs > 0 && deathCheckMs < intervalMs) {
      deathTimer = setInterval(() => {
        if (halted || reportedDead || !shouldRun()) return;
        if (!isAlive()) {
          reportDead(
            stopRequested
              ? `engine pid ${pid} is gone ${Date.now() - stopAt}ms after the wedge stop; reporting the death so it is respawned`
              : `engine pid ${pid} is gone; reporting the death so it is respawned`,
          );
        }
      }, deathCheckMs);
      deathTimer.unref?.();
    }
  }

  return {
    tick,
    stop() {
      halted = true;
      if (timer) clearInterval(timer);
      timer = null;
      if (deathTimer) clearInterval(deathTimer);
      deathTimer = null;
    },
    state: () => ({ failures, running, halted, stopRequested, escalated, gaveUp, reportedDead }),
  };
}
