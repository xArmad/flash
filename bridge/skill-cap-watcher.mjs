#!/usr/bin/env node
/**
 * §67b 2026-11-05 — self-healing watcher for the Cursor skill-description
 * cap patch.
 *
 * Owner, 2026-11-05 01:02 local:
 *   > "a cursor update will overwrite" nah, I don't want me or anyone to
 *   > re-run anything, everything should work out the box all the time.
 *
 * This process is kept alive by the Flash supervisor (§67d,
 * `skill-cap-keeper.mjs`; the §67b logon Scheduled Task and its installer
 * were removed because the owner's one switch is Flash) and re-applies the
 * patch whenever Cursor's updater writes a fresh `cursor-agent-exec/dist/
 * main.js`. The patcher itself (`patch-skill-desc-cap.mjs`) is idempotent
 * and refuses to mis-apply, so running it on every change is safe.
 *
 * Why a watcher and not a schtasks poll:
 *  - `fs.watch` on Windows uses `ReadDirectoryChangesW`. It does not hold
 *    an exclusive handle, so it never blocks Cursor's updater from
 *    replacing files.
 *  - A Cursor update unpacks the extension atomically in the installer,
 *    so there is one or two change events per update. The watcher reacts
 *    within a second instead of waiting for a polling interval.
 *
 * Invariants / rules obeyed:
 *  - Never calls taskkill (owner rule). The patcher attempts the write;
 *    if Windows denies it, the watcher logs the error and tries again on
 *    the next change event.
 *  - Single-instance: refuses to start if a running watcher owns the
 *    pidfile. A stale pidfile is detected and reclaimed.
 *  - Writes log and pidfile under `C:\\ProgramData\\reversecursor\\`
 *    (per-machine), never into the project cwd or into `/memories`.
 *  - Log rotates at ~1 MB.
 *
 * Usage:
 *   node bridge/skill-cap-watcher.mjs            # run forever
 *   node bridge/skill-cap-watcher.mjs --once     # apply once and exit
 *   node bridge/skill-cap-watcher.mjs --status   # print JSON state and exit
 *   node bridge/skill-cap-watcher.mjs --stop     # ask the running watcher to exit
 *
 * Exit codes: 0 clean exit, 1 another watcher already running, 2 target
 * directory not found, 64 bad arguments.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { recordPatch } from "./patch-state.mjs";
import { capState } from "./skill-cap-shape.mjs";

const SELF = fileURLToPath(import.meta.url);
const SELF_DIR = path.dirname(SELF);
const PATCHER = path.join(SELF_DIR, "patch-skill-desc-cap.mjs");

const TARGET_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "Cursor",
  "resources",
  "app",
  "extensions",
  "cursor-agent-exec",
  "dist",
);
const TARGET = path.join(TARGET_DIR, "main.js");

// Use ProgramData so the task can run even if the user profile changes.
const STATE_DIR = path.join(
  process.env.PROGRAMDATA || "C:\\ProgramData",
  "reversecursor",
);
const PIDFILE = path.join(STATE_DIR, "skill-cap-watcher.pid");
const LOGFILE = path.join(STATE_DIR, "skill-cap-watcher.log");
const STOPFILE = path.join(STATE_DIR, "skill-cap-watcher.stop");
// Why the last apply failed, for the Flash controls panel to show.
// §67e (owner, 2026-11-05 01:56 local: "it doesn't need to fucking alert
// me, i just want a status like on the flash controls"): §67c's Windows
// toast is gone. The watcher only records the reason here; the Flash panel
// (`flash-switch/control.js` skillCapStatus) reads it with the live patch
// state and the watcher pid. A successful apply deletes the file.
const REASONFILE = path.join(STATE_DIR, "skill-cap-watcher.reason.json");
const LOG_MAX = 1024 * 1024;

function fingerprint() {
  try {
    const st = fs.statSync(TARGET);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

function readReason() {
  try { return JSON.parse(fs.readFileSync(REASONFILE, "utf8")); } catch { return null; }
}

function recordReason(error, reason) {
  const err = error || "unknown-error";
  const key = `${err}:${fingerprint()}`;
  const prev = readReason();
  if (prev && prev.key === key) return; // same failure on the same file
  try {
    ensureStateDir();
    fs.writeFileSync(REASONFILE, JSON.stringify({ key, error: err, reason, at: new Date().toISOString(), target: TARGET }, null, 2), "utf8");
  } catch {}
  log("off", "patch not applied", { error: err, reason });
}

function clearReason() {
  if (!fs.existsSync(REASONFILE)) return;
  try { fs.unlinkSync(REASONFILE); } catch {}
  log("on", "patch applied again");
}

const DEBOUNCE_MS = 500;
// No cooldown: an update may land right after the watcher's startup apply,
// and we must still react. Debounce alone coalesces the burst of events
// `ReadDirectoryChangesW` emits for a single updater write.
const RETRY_MS = 30_000;

function ensureStateDir() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  } catch {}
}

let silentConsole = false;
function log(level, msg, extra) {
  ensureStateDir();
  const ts = new Date().toISOString();
  const line = extra !== undefined ? `${ts} ${level} ${msg} ${JSON.stringify(extra)}` : `${ts} ${level} ${msg}`;
  try {
    const st = fs.statSync(LOGFILE);
    if (st.size > LOG_MAX) {
      const bak = LOGFILE + ".1";
      try { fs.unlinkSync(bak); } catch {}
      try { fs.renameSync(LOGFILE, bak); } catch {}
    }
  } catch {}
  try {
    fs.appendFileSync(LOGFILE, line + "\n");
  } catch {}
  // --once / --status / --stop callers want pure JSON on stdout. Daemon
  // mode echoes logs to stdout so a `node skill-cap-watcher.mjs` in a
  // console shows live progress.
  if (!silentConsole) process.stdout.write(line + "\n");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

function readPidfile() {
  try {
    const n = Number(fs.readFileSync(PIDFILE, "utf8").trim());
    if (!Number.isFinite(n)) return null;
    return n;
  } catch {
    return null;
  }
}

function writePidfile() {
  ensureStateDir();
  fs.writeFileSync(PIDFILE, String(process.pid), "utf8");
}

function removePidfile() {
  try { fs.unlinkSync(PIDFILE); } catch {}
}

function parseArgs(argv) {
  const out = { once: false, status: false, stop: false };
  for (const a of argv) {
    switch (a) {
      case "--once": out.once = true; break;
      case "--status": out.status = true; break;
      case "--stop": out.stop = true; break;
      case "--help": case "-h": out.help = true; break;
      default: out.bad = a;
    }
  }
  return out;
}

function nodeBin() {
  return process.execPath;
}

function runPatcher(reason) {
  const res = spawnSync(nodeBin(), [PATCHER, "--apply", "--json"], {
    windowsHide: true,
    encoding: "utf8",
  });
  let row = null;
  try {
    row = res.stdout ? JSON.parse(res.stdout) : null;
  } catch {}
  log("patch", reason, {
    exit: res.status,
    ok: row?.ok ?? null,
    action: row?.action ?? null,
    state: row?.stateAfter ?? row?.state ?? null,
    error: row?.error ?? null,
    stderr: (res.stderr || "").trim().slice(0, 400) || undefined,
  });
  // §Cursor-update: the watcher is what actually re-applies after a Cursor
  // update, so it is also what reports the outcome to the panel and doctor.
  // A dry-run row (no `action`) means the patcher refused (unknown/mixed);
  // record that verdict too, so the panel can name the reason.
  try {
    const state = row?.stateAfter ?? row?.state ?? detectStateOfTarget();
    if (row) recordPatch("skill-cap", { state, target: TARGET, reason: row.error || null, action: row.action || "refused", by: "watcher", trigger: reason });
  } catch {}
  if (row?.ok === true && (row.stateAfter ?? row.state) === "patched") clearReason();
  else recordReason(row?.error ?? (res.error ? "patcher-spawn-failed" : "no-row"), reason);
  return row;
}

/** The patcher owns the detection; ask it rather than re-implementing the shape here. */
function detectStateOfTarget() {
  const res = spawnSync(nodeBin(), [PATCHER, "--json"], { windowsHide: true, encoding: "utf8" });
  try {
    const row = res.stdout ? JSON.parse(res.stdout) : null;
    return row?.stateAfter ?? row?.state ?? "unknown";
  } catch {
    return "unknown";
  }
}

// §74d: the short poll read the whole ~9.8 MB main.js every 2 s (~123 ms of
// scanning each time, ~423 GB of reads a day). The state only changes when
// the file does, so the size+mtime fingerprint decides whether to read.
let stateCache = { stamp: "", state: "missing" };

export function targetStamp(file = TARGET) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "";
  }
}

function readTargetState() {
  const stamp = targetStamp();
  if (!stamp) return "missing";
  if (stamp === stateCache.stamp) return stateCache.state;
  // One source per fact: skill-cap-shape.mjs owns the detection, so this file
  // never grows a second copy of the pattern that drifts when Cursor renames
  // the helper. Reading ~10 MB once per file change is what the old copy did.
  let state = "unknown";
  try {
    state = capState(fs.readFileSync(TARGET, "utf8")).state;
  } catch {
    return "missing";
  }
  stateCache = { stamp, state };
  return state;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(
      "skill-cap-watcher.mjs: keep Cursor's description cap patched across updates.\n" +
        "  (no args)   run forever and re-apply on every change\n" +
        "  --once      apply once, print JSON, exit\n" +
        "  --status    print JSON state (running pid, target state, last log line)\n" +
        "  --stop      ask the running watcher to exit\n",
    );
    return 0;
  }
  if (args.bad) {
    process.stderr.write(`unknown arg: ${args.bad}\n`);
    return 64;
  }

  if (args.status) {
    const pid = readPidfile();
    const running = pid !== null && pidAlive(pid);
    const state = readTargetState();
    let lastLine = null;
    try {
      const body = fs.readFileSync(LOGFILE, "utf8");
      const lines = body.split(/\r?\n/).filter(Boolean);
      lastLine = lines[lines.length - 1] ?? null;
    } catch {}
    process.stdout.write(
      JSON.stringify(
        { running, pid, pidfile: PIDFILE, logfile: LOGFILE, target: TARGET, state, patchOn: state === "patched", reason: readReason(), lastLine },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }

  if (args.stop) {
    ensureStateDir();
    fs.writeFileSync(STOPFILE, new Date().toISOString(), "utf8");
    const pid = readPidfile();
    process.stdout.write(JSON.stringify({ ok: true, requestedStopOf: pid, stopfile: STOPFILE }, null, 2) + "\n");
    return 0;
  }

  if (args.once) {
    silentConsole = true;
    const row = runPatcher("once");
    process.stdout.write(JSON.stringify(row ?? { ok: false, error: "no-row" }, null, 2) + "\n");
    return row?.ok ? 0 : 2;
  }

  // Run-forever mode. Single-instance guard.
  const existingPid = readPidfile();
  if (existingPid !== null && pidAlive(existingPid) && existingPid !== process.pid) {
    log("start", "another watcher already running", { pid: existingPid });
    return 1;
  }
  try { fs.unlinkSync(STOPFILE); } catch {}
  writePidfile();

  let stopped = false;
  function shutdown(reason) {
    if (stopped) return;
    stopped = true;
    log("stop", reason);
    removePidfile();
    process.exit(0);
  }
  process.on("SIGINT", () => shutdown("sigint"));
  process.on("SIGTERM", () => shutdown("sigterm"));
  process.on("SIGHUP", () => shutdown("sighup"));

  log("start", "watcher up", { pid: process.pid, target: TARGET, node: nodeBin() });

  // Apply once at startup regardless of the current state, so a fresh
  // Cursor install is covered immediately.
  runPatcher("startup");

  let debounceTimer = null;
  let watcher = null;

  function schedulePatch(reason) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const state = readTargetState();
      if (state === "patched" || state === "missing") {
        log("skip", "no-op", { reason, state });
        return;
      }
      runPatcher(reason);
    }, DEBOUNCE_MS);
  }

  // A Cursor update while it runs (press the update, it installs under a
  // live window) briefly removes the target. `schedulePatch` above already
  // treats that as a no-op rather than "unpatched", so patching can never
  // race the installer; the next change event or poll re-checks.
  function pollStopfile() {
    try {
      if (fs.existsSync(STOPFILE)) {
        try { fs.unlinkSync(STOPFILE); } catch {}
        shutdown("stopfile");
      }
    } catch {}
  }
  setInterval(pollStopfile, 2000).unref?.();

  function startWatch() {
    if (watcher) {
      try { watcher.close(); } catch {}
      watcher = null;
    }
    if (!fs.existsSync(TARGET_DIR)) {
      log("warn", "target-dir-missing, retrying later", { dir: TARGET_DIR });
      setTimeout(startWatch, RETRY_MS);
      return;
    }
    try {
      watcher = fs.watch(
        TARGET_DIR,
        { recursive: false, persistent: true },
        (eventType, filename) => {
          // fs.watch on Windows (ReadDirectoryChangesW) can emit filename
          // as `null` for a brief rename sequence. Treat a null filename
          // as "something in the directory changed" and re-check anyway.
          if (filename && filename !== "main.js") return;
          log("event", "fs.watch fired", { eventType, filename });
          schedulePatch(`${eventType}:${filename ?? "unknown"}`);
        },
      );
      watcher.on("error", (err) => {
        log("watch-error", String((err && err.message) || err));
        setTimeout(startWatch, RETRY_MS);
      });
      log("watch", "watching", { dir: TARGET_DIR });
    } catch (err) {
      log("watch-error", String((err && err.message) || err));
      setTimeout(startWatch, RETRY_MS);
    }
  }
  startWatch();

  // Defensive poll: fs.watch on some paths can miss a rename-in-place.
  // A short poll keeps the proof reliable and covers edge cases a real
  // Cursor updater might trip. The 5-minute poll stays for the "Dropbox-
  // style swap" case where the directory itself is replaced.
  setInterval(() => {
    const state = readTargetState();
    if (state === "unpatched") schedulePatch("short-poll");
  }, 2000).unref?.();

  setInterval(() => {
    const state = readTargetState();
    if (state === "unpatched") {
      log("poll", "found unpatched during 5-min poll", { state });
      schedulePatch("poll");
    } else if (state === "unknown" || state === "mixed") {
      log("poll", "unexpected state", { state });
      // runPatcher records the reason (deduped per main.js fingerprint).
      runPatcher("poll-" + state);
    }
  }, 5 * 60_000);

  // Node otherwise has no refs to keep the loop going; the referenced
  // interval above keeps it.
  return new Promise(() => {});
}

main().then(
  (code) => process.exit(code ?? 0),
  (err) => {
    log("fatal", String(err && err.message || err));
    process.exit(1);
  },
);
