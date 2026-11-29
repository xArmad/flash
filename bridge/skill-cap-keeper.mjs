/**
 * §67d 2026-11-05 — Flash owns the skill-cap watcher.
 *
 * Owner, 2026-11-05 01:37 local: "Why would u build it like that? why isn't
 * it apart of flash?" §67b had registered a Windows logon Scheduled Task.
 * That broke two recorded decisions: the original ask ("remove that
 * limiter/bug using flash") and the 2026-10-24 rule in flash-supervisor.mjs
 * (the one switch is the extension, "not a tray app and not a sign-in
 * startup entry"). Now the Flash supervisor keeps the watcher alive:
 *
 *   - tick(): called from the supervisor's existing 5 s interval. If no
 *     watcher is alive (own child or the pid in the watcher's pidfile), it
 *     spawns one hidden. Spawns are throttled to one per 30 s, so a watcher
 *     that refuses to start (exit 1, another copy owns the pidfile) cannot
 *     loop.
 *   - Adoption: a watcher left by an earlier supervisor (restart-supervisor
 *     uses TerminateProcess, which does not take children with it) is
 *     reused through its pidfile, the same pattern as §51 (engine) and §56
 *     (slot).
 *   - stop(): Flash off. Writes the watcher's stopfile so an adopted copy
 *     exits too (it polls every 2 s); the supervisor also kills its own
 *     child via its `children` set. The on-disk patch stays applied.
 *
 * Separate process, not in-process: a throw or hang in the watcher can
 * never stop the supervisor's tick, which also runs the slot health check.
 * Every entry point here is wrapped so it cannot throw into the supervisor.
 */
import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function createSkillCapKeeper({
  root,
  log = () => {},
  env = process.env,
  nodePath = process.execPath,
  spawn = nodeSpawn,
  throttleMs = 30_000,
  onChild = () => {},
} = {}) {
  const watcherScript = path.join(root, "skill-cap-watcher.mjs");
  const stateDir = path.join(env.PROGRAMDATA || "C:\\ProgramData", "reversecursor");
  const pidFile = path.join(stateDir, "skill-cap-watcher.pid");
  const stopFile = path.join(stateDir, "skill-cap-watcher.stop");
  let child = null;
  let lastSpawnAt = 0;
  let adoptedPid = 0;

  function alive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
  }
  function pidFromFile() {
    try { return Number(fs.readFileSync(pidFile, "utf8").trim()) || 0; } catch { return 0; }
  }

  function tick() {
    try {
      if (!fs.existsSync(watcherScript)) return "no-script";
      if (child && child.exitCode === null && !child.killed) return "own";
      const other = pidFromFile();
      if (other && alive(other)) {
        if (adoptedPid !== other) {
          adoptedPid = other;
          log(`§67d adopted skill-cap watcher pid=${other}`);
        }
        return "adopted";
      }
      adoptedPid = 0;
      const now = Date.now();
      if (now - lastSpawnAt < throttleMs) return "throttled";
      lastSpawnAt = now;
      // No `detached`: the watcher is ours and goes with Flash. windowsHide
      // = CREATE_NO_WINDOW, so node gets no visible console (§58e/§59).
      const c = spawn(nodePath, [watcherScript], {
        cwd: root,
        env,
        windowsHide: true,
        stdio: "ignore",
      });
      c.on("error", (e) => log(`§67d skill-cap watcher spawn error: ${e?.message || e}`));
      c.on("exit", (code) => {
        if (child === c) child = null;
        log(`§67d skill-cap watcher pid=${c.pid} exited ${code}`);
      });
      child = c;
      onChild(c);
      log(`§67d started skill-cap watcher pid=${c.pid}`);
      return "spawned";
    } catch (e) {
      log(`§67d skill-cap keeper error: ${e?.message || e}`);
      return "error";
    }
  }

  function stop() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(stopFile, new Date().toISOString(), "utf8");
    } catch {}
    try { if (child && child.exitCode === null) child.kill(); } catch {}
  }

  return { tick, stop, get childPid() { return child?.pid ?? 0; }, get adoptedPid() { return adoptedPid; }, pidFile, stopFile };
}
