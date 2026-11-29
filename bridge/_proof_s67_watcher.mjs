#!/usr/bin/env node
/**
 * @proof-kind state (patches the installed Cursor bundle and needs its pre-patch backup)
 * §67b proof — the watcher re-applies the patch after a simulated Cursor
 * update, and refuses to start a second time.
 *
 * Simulated update: restore the pre-patch backup over the live target.
 * The watcher must detect the change and re-patch within a few seconds.
 *
 * Also exercises:
 *   - --once idempotence,
 *   - --status output shape,
 *   - --stop pathway,
 *   - single-instance pidfile guard.
 *
 * Exit 0 PASS, non-zero FAIL.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const WATCHER = path.join(SELF_DIR, "skill-cap-watcher.mjs");
const TARGET = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "Cursor",
  "resources",
  "app",
  "extensions",
  "cursor-agent-exec",
  "dist",
  "main.js",
);
const BACKUP = TARGET + ".bak-skill-desc-cap";
const STATE_DIR = path.join(process.env.PROGRAMDATA || "C:\\ProgramData", "reversecursor");
const PIDFILE = path.join(STATE_DIR, "skill-cap-watcher.pid");

const NODE = process.execPath;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readState() {
  try {
    const src = fs.readFileSync(TARGET, "utf8");
    const old = src.indexOf("function Nv(e){return(0,Re.Ti)(e,1536)}") !== -1;
    const neu = src.indexOf("function Nv(e){return(0,Re.Ti)(e,9e15)}") !== -1;
    if (old && !neu) return "unpatched";
    if (!old && neu) return "patched";
    return "unknown";
  } catch {
    return "missing";
  }
}

let pass = true;
function check(name, ok, detail) {
  if (!ok) pass = false;
  console.log(`[${ok ? "OK  " : "FAIL"}] ${name}`);
  if (detail) console.log("       " + detail);
}

async function stopWatcher() {
  // Prefer the stopfile route (the watcher polls every 2s).
  spawnSync(NODE, [WATCHER, "--stop"], { encoding: "utf8" });
  // Wait for the pidfile to go away.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!fs.existsSync(PIDFILE)) return true;
    await sleep(200);
  }
  return !fs.existsSync(PIDFILE);
}

async function main() {
  console.log("§67b watcher proof");
  console.log("=".repeat(70));

  if (!fs.existsSync(BACKUP)) {
    check("pre-patch backup exists (required for this proof)", false, `missing ${BACKUP}`);
    return 1;
  }

  // Ensure no prior watcher is running.
  if (fs.existsSync(PIDFILE)) {
    console.log("tearing down any prior watcher before the test");
    await stopWatcher();
  }

  const startState = readState();
  check("live file is in a known state before the test", startState === "patched" || startState === "unpatched", `state=${startState}`);

  // 1) --once idempotence from an already-patched state.
  const once = spawnSync(NODE, [WATCHER, "--once"], { encoding: "utf8" });
  let onceJson = null;
  try {
    const jsonStart = once.stdout.indexOf("{");
    onceJson = jsonStart >= 0 ? JSON.parse(once.stdout.slice(jsonStart)) : null;
  } catch {}
  check(
    "--once exits 0 and reports ok against the patched target",
    once.status === 0 && onceJson && onceJson.ok === true,
    `exit=${once.status}, action=${onceJson?.action}, state=${onceJson?.state ?? onceJson?.stateAfter}`,
  );

  // 2) Simulate a Cursor update: restore the pre-patch bytes.
  console.log("simulating a Cursor update by restoring the pre-patch backup over the live file");
  fs.copyFileSync(BACKUP, TARGET);
  await sleep(100);
  const afterRestore = readState();
  check("after simulated update, target is back to unpatched", afterRestore === "unpatched", `state=${afterRestore}`);

  // 3) Start the watcher in the background and wait.
  console.log("starting watcher in background");
  const child = spawn(NODE, [WATCHER], {
    detached: false,
    stdio: "ignore",
    windowsHide: true,
  });
  // Wait for the watcher's startup patch to run.
  let repatched = false;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (readState() === "patched") { repatched = true; break; }
  }
  check("watcher re-applied the patch within 10s of startup (startup path)", repatched, `state=${readState()}`);

  // 4) Second simulated update while the watcher is running.
  console.log("second simulated update, watcher still running");
  fs.copyFileSync(BACKUP, TARGET);
  await sleep(100);
  check("second update reverted the target", readState() === "unpatched", `state=${readState()}`);

  let repatched2 = false;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (readState() === "patched") { repatched2 = true; break; }
  }
  check(
    "watcher re-applied the patch within 10s of the fs.watch event",
    repatched2,
    `state=${readState()}`,
  );

  // 5) --status reports the running watcher.
  const status = spawnSync(NODE, [WATCHER, "--status"], { encoding: "utf8" });
  let statusJson = null;
  try { statusJson = JSON.parse(status.stdout); } catch {}
  check(
    "--status reports a live watcher pid",
    status.status === 0 && statusJson?.running === true && typeof statusJson.pid === "number",
    `running=${statusJson?.running} pid=${statusJson?.pid} state=${statusJson?.state}`,
  );

  // 6) Single-instance guard: a second long-run watcher must refuse.
  const second = spawnSync(NODE, [WATCHER], { encoding: "utf8", timeout: 5000 });
  check(
    "a second watcher refuses to run (single-instance guard)",
    second.status === 1,
    `exit=${second.status}`,
  );

  // 7) --stop drains the watcher cleanly.
  const stopped = await stopWatcher();
  check("--stop takes the watcher down and removes the pidfile", stopped && !fs.existsSync(PIDFILE), `pidfilePresent=${fs.existsSync(PIDFILE)}`);
  try { child.kill(); } catch {}

  console.log("=".repeat(70));
  console.log(pass ? "PASS" : "FAIL");
  return pass ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error("proof error:", err);
  process.exit(1);
});
