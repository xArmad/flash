#!/usr/bin/env node
/**
 * §55 2026-11-01 — Reap orphaned Node processes left by _run_proofs.mjs
 * sweeps. Preserves the live slot and supervisor pids by command-line
 * match, not by hard-coded number, so this stays safe across restarts.
 *
 * Problem the reaper exists for:
 *   _run_proofs.mjs spawns each proof as a child Node process. Several
 *   LIVE proofs (prefix_cost, sendfinalsummary, etc.) do a `for await`
 *   over an SSE stream from the slot, with their own timeout via
 *   `Date.now() + 90_000`. When the sweep's outer per-proof timeout
 *   (15s offline, 60s live) fires FIRST, the sweep marks the proof as
 *   TIMEOUT and moves on — but the CHILD NODE PROCESS keeps running,
 *   still reading the SSE stream, holding ~150 MB resident per child.
 *
 *   Observed on 2026-11-01: 60+ orphans at 60-294 MB each = ~8-10 GB
 *   leaked RAM. That memory pressure is what killed Cursor twice while
 *   the owner was AFK (OOM dialog once, silent close once).
 *
 * Safety rules enforced here:
 *   1. Only kill node.exe (not supervisor's cursor-byok-desktop, not
 *      the owner's unrelated apps).
 *   2. Only kill processes whose command line references a `_proof_`
 *      script in bridge/. Live Node sessions for Cursor's extensions,
 *      MCP servers, etc. have different cmdlines and stay untouched.
 *   3. Explicitly skip the live slot child (parent-pid == supervisor
 *      pid from flash-supervisor.pid) and the supervisor itself. Even
 *      if the reaper's filter were buggy, these two are hard-skipped.
 *   4. Report before/after count + total MB freed, so a human sees
 *      proof the reaper did real work.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUPERVISOR_PID_FILE = path.join(HERE, "flash-supervisor.pid");

function readSupervisorPid() {
  try { return Number(readFileSync(SUPERVISOR_PID_FILE, "utf8").trim()); }
  catch { return 0; }
}

function psQuery() {
  // Get-CimInstance returns one object per process; we need pid + cmdline +
  // workingset + parentpid. Serialize to JSON for a clean parse.
  const script = `Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | ForEach-Object { @{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; cmd = ($_.CommandLine | ForEach-Object { $_ }); ws = [int64]$_.WorkingSetSize } } | ConvertTo-Json -Depth 2 -Compress`;
  const out = execSync(`powershell -NoProfile -NonInteractive -Command "${script.replace(/"/g, '\\"')}"`, {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  const trimmed = out.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function killPid(pid) {
  try {
    execSync(`powershell -NoProfile -Command "Stop-Process -Id ${pid} -Force -EA 0"`, {
      windowsHide: true,
      stdio: "ignore",
    });
    return true;
  } catch { return false; }
}

const supPid = readSupervisorPid();
const procs = psQuery();

const protect = new Set([supPid].filter(Boolean));
// Also protect any direct children of the supervisor (slot child, future detached engine).
for (const p of procs) {
  if (p.parent === supPid) protect.add(p.pid);
}

// Target: node processes whose cmdline includes `_proof_` in bridge/.
const victims = procs.filter((p) => {
  if (protect.has(p.pid)) return false;
  if (!p.cmd) return false;
  const cmd = String(p.cmd).toLowerCase();
  if (!cmd.includes("\\bridge\\_proof_") && !cmd.includes("/bridge/_proof_")) return false;
  return true;
});

const beforeMB = Math.round(victims.reduce((a, b) => a + (b.ws || 0), 0) / (1024 * 1024));

console.log(JSON.stringify({
  phase: "pre",
  supervisorPid: supPid,
  totalNodeProcs: procs.length,
  protected: Array.from(protect),
  victims: victims.length,
  estimatedMBFreed: beforeMB,
}, null, 2));

let killed = 0;
for (const v of victims) {
  if (killPid(v.pid)) killed++;
}

// Brief wait for Windows to release handles, then recount.
await new Promise((r) => setTimeout(r, 1500));
const after = psQuery().filter((p) => {
  if (protect.has(p.pid)) return false;
  if (!p.cmd) return false;
  const cmd = String(p.cmd).toLowerCase();
  return cmd.includes("\\bridge\\_proof_") || cmd.includes("/bridge/_proof_");
});

console.log(JSON.stringify({
  phase: "post",
  killRequested: victims.length,
  killConfirmed: killed,
  stillAlive: after.length,
  freedMB: beforeMB - Math.round(after.reduce((a, b) => a + (b.ws || 0), 0) / (1024 * 1024)),
}, null, 2));
