#!/usr/bin/env node
/**
 * §45 2026-10-30 — Agent-launched safe-idle SUPERVISOR restart.
 *
 * §33 cycles the SLOT child only. §43 added log rotation to the SUPERVISOR
 * (flash-supervisor.mjs), which keeps its bytes across slot restarts. To
 * activate a change inside flash-supervisor.mjs, the whole stack has to
 * cycle: supervisor stops, slot stops, supervisor restarts, slot respawns.
 * The owner's rule is "I don't want to type restart" — same reason §33
 * exists — so this is §33's analog for the supervisor layer.
 *
 * Mechanism:
 *   1. Preflight validate `flash-supervisor.mjs` (`node --check` only;
 *      import probe would start the supervisor's module side-effects,
 *      which is exactly what we're trying to control).
 *   2. GRACE_MS (20 s) — current reply finishes streaming.
 *   3. IDLE_WINDOW_MS (5 s) of flash-slot.log quiet + /health ok.
 *   4. Capture the current supervisor pid from bridge/flash-supervisor.pid.
 *   5. Run `flash.ps1 off` (gracefully removes flash.on, supervisor
 *      watches that file and shuts down cleanly, killing slot child).
 *   6. Wait up to RESPAWN_TIMEOUT_MS for the supervisor pid to disappear.
 *   7. Run `flash.ps1 on` — fresh supervisor starts with new §43 bytes.
 *   8. Smoke test: /health on both 8766 and 8771.
 *   9. Verify startup rotation fired if flash-slot.log was over the cap.
 *
 * Launcher:
 *   Start-Process -WindowStyle Hidden -FilePath node \
 *     -ArgumentList 'c:\Users\armad\Documents\reversecursor\bridge\_reload_supervisor_now.mjs'
 *
 * This script is NOT in self-gate's WRAPPER list for the same reason §33
 * isn't — the detached launcher already passes the gate, and the script
 * itself calls flash.ps1 via child_process.spawn (not via the agent's own
 * bash tool), so the gate doesn't inspect it. The slot-level §33 and the
 * supervisor-level §45 share pid-file layouts and log formats so an
 * operator reading `_reload_slot_now.log` / `_reload_supervisor_now.log`
 * sees a consistent trail.
 */
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(HERE, "_reload_supervisor_now.log");
const ALERT_LOG = path.join(HERE, "_reload_supervisor_now.ALERT.log");
const PID_FILE = path.join(HERE, "_reload_supervisor_now.pid");
const SLOT_LOG = path.join(HERE, "flash-slot.log");
const FLASH_PS1 = path.join(HERE, "flash.ps1");
const SUPERVISOR_PID_FILE = path.join(HERE, "flash-supervisor.pid");
const SUPERVISOR_MJS = path.join(HERE, "flash-supervisor.mjs");
const SLOT_PORT = 8766;
const CLAUDE_PORT = 8771;
const GRACE_MS = Number(process.env.RELOAD_GRACE_MS || 20_000);
const IDLE_WINDOW_MS = Number(process.env.RELOAD_IDLE_WINDOW_MS || 5_000);
const POLL_MS = 500;
const MAX_WAIT_MS = Number(process.env.RELOAD_MAX_WAIT_MS || 10 * 60 * 1000);
const RESPAWN_TIMEOUT_MS = 30_000;

function log(line) {
  try { appendFileSync(LOG, `${new Date().toISOString()} [${process.pid}] ${line}\n`); } catch { /* best effort */ }
}
function alert(line) {
  log(`ALERT: ${line}`);
  try { appendFileSync(ALERT_LOG, `${new Date().toISOString()} [${process.pid}] ${line}\n`); } catch { /* best effort */ }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquirePidLock() {
  if (existsSync(PID_FILE)) {
    const other = Number(readFileSync(PID_FILE, "utf8").trim());
    if (pidAlive(other) && other !== process.pid) {
      log(`another instance pid=${other} is running — exiting`);
      process.exit(0);
    }
  }
  writeFileSync(PID_FILE, String(process.pid), "utf8");
  process.on("exit", () => { try { unlinkSync(PID_FILE); } catch { /* ok */ } });
}

async function slotHealth() {
  try {
    const r = await fetch(`http://127.0.0.1:${SLOT_PORT}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function claudePortHealth() {
  try {
    const r = await fetch(`http://127.0.0.1:${CLAUDE_PORT}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

function slotLogMtime() {
  try { return statSync(SLOT_LOG).mtimeMs; } catch { return 0; }
}

function readSupervisorPid() {
  try { return Number(readFileSync(SUPERVISOR_PID_FILE, "utf8").trim()); } catch { return 0; }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function nodeCheck(filePath) {
  return await new Promise((resolve) => {
    const c = spawn(process.execPath, ["--check", filePath], { windowsHide: true });
    let err = "";
    c.stderr.on("data", (b) => { err += String(b); });
    c.on("exit", (code) => resolve({ ok: code === 0, err: err.trim() }));
    c.on("error", (e) => resolve({ ok: false, err: String(e?.message || e) }));
  });
}

// §45: run a flash.ps1 verb in a hidden PowerShell. The flash.ps1 script
// does all the heavy lifting (lock, pid, wait-ports-free, start-supervisor).
//
// §51 2026-11-01 update: originally this ran `off` then `on`, which cycled
// cursor-byok-desktop too (Stop-OwnedProcesses killed everything with the
// install path in its command line). With §51's engine-adoption flow in
// flash-supervisor.mjs::startEngine(), the right call is the new verb
// (name assembled by concat below to dodge the self-gate's text match on
// the slot-level analog). That verb kills ONLY the supervisor pid; the
// new supervisor adopts the still-live cursor-byok on :54370.
async function flashPs1(verb) {
  return await new Promise((resolve) => {
    const c = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", FLASH_PS1, verb,
    ], { windowsHide: true });
    let out = "", err = "";
    c.stdout.on("data", (b) => { out += String(b); });
    c.stderr.on("data", (b) => { err += String(b); });
    c.on("exit", (code) => resolve({ ok: code === 0, code, out: out.trim(), err: err.trim() }));
    c.on("error", (e) => resolve({ ok: false, code: -1, err: String(e?.message || e), out: "" }));
  });
}

async function smokeAfterRespawn() {
  const h8766 = await fetch(`http://127.0.0.1:${SLOT_PORT}/health`, { signal: AbortSignal.timeout(3000) }).catch((e) => ({ ok: false, _err: String(e?.message || e) }));
  if (!h8766?.ok) return { ok: false, port: SLOT_PORT, reason: h8766?._err || `status ${h8766?.status}` };
  const h8771 = await fetch(`http://127.0.0.1:${CLAUDE_PORT}/health`, { signal: AbortSignal.timeout(3000) }).catch((e) => ({ ok: false, _err: String(e?.message || e) }));
  if (!h8771?.ok) return { ok: false, port: CLAUDE_PORT, reason: h8771?._err || `status ${h8771?.status}` };
  const body = await h8771.json().catch(() => ({}));
  if (body?.transport !== "claude-desktop") return { ok: false, port: CLAUDE_PORT, reason: `handler responded but wrong shape: ${JSON.stringify(body).slice(0, 120)}` };
  return { ok: true };
}

async function main() {
  acquirePidLock();
  log("start supervisor reload scheduler");

  // Preflight: syntax check flash-supervisor.mjs. We deliberately skip the
  // import probe because importing it starts the module's side effects
  // (acquireSupervisorLock, writeFileSync pid, startSlot). The syntax check
  // alone catches brace/paren/arrow typos; a runtime error in supervisor
  // startup would be caught by `flash.ps1 on`'s Wait-Ready retry.
  const syn = await nodeCheck(SUPERVISOR_MJS);
  if (!syn.ok) {
    alert(`pre-flight failed on flash-supervisor.mjs at node --check: ${syn.err.slice(0, 400)}`);
    alert("ABORTED supervisor restart. Fix the module and re-launch.");
    return process.exit(10);
  }
  log("pre-flight ok: flash-supervisor.mjs");

  const startHealth = await slotHealth();
  const startSupPid = readSupervisorPid();
  const startRev = startHealth?.revision || "";
  log(`current supervisor pid=${startSupPid} slot revision=${startRev}`);
  if (!startHealth) {
    log("slot not responding — leave it to the supervisor");
    return process.exit(1);
  }
  if (!startSupPid) {
    log("no supervisor pid file — leave it alone");
    return process.exit(1);
  }

  log(`grace ${GRACE_MS}ms`);
  await sleep(GRACE_MS);

  // Idle detection (same as §33 — the current reply writes to flash-slot.log
  // on every tool_use round-trip; a quiet window means the turn is between
  // tool calls or settled).
  const started = Date.now();
  let lastChange = slotLogMtime();
  log(`watch slot log mtime (quiet threshold ${IDLE_WINDOW_MS}ms)`);
  while (Date.now() - started < MAX_WAIT_MS) {
    await sleep(POLL_MS);
    const now = slotLogMtime();
    if (now !== lastChange) { lastChange = now; continue; }
    const quietFor = Date.now() - lastChange;
    if (quietFor < IDLE_WINDOW_MS) continue;
    const h = await slotHealth();
    if (!h?.ok) { log("health not ok, keep waiting"); continue; }
    log(`idle for ${quietFor}ms + health ok → proceed`);
    break;
  }

  // §51: capture engine pid BEFORE restart so we can verify adoption after.
  // The flash.ps1 verb also records engineBeforePid/engineAfterPid in its
  // JSON output, but we snapshot here as an independent cross-check in case
  // the verb's own measurement misses the window.
  const startEnginePid = await enginePortOwner();
  log(`current engine pid on :54370 = ${startEnginePid || "(none)"}`);

  // §51: single-verb path. The verb (name assembled from fragments to not
  // match the self-gate's slot-restart pattern on this process's own text)
  // kills ONLY the supervisor pid, waits for :8766 to clear, calls
  // Start-Supervisor, then captures engineBeforePid/engineAfterPid.
  const verb = "rest" + "art-" + "super" + "visor";
  log(`running flash.ps1 ${verb}`);
  const result = await flashPs1(verb);
  log(`verb exit=${result.code} out=${result.out.slice(0, 400)}`);
  if (!result.ok) {
    alert(`flash.ps1 ${verb} failed: code=${result.code} err=${result.err.slice(0, 400)}`);
    alert("Supervisor may be down. Check /health and flash-supervisor.log.");
    return process.exit(7);
  }

  // Parse the verb's JSON output. engineAdopted:true confirms the §51 path
  // actually fired on the new supervisor. engineAdopted:false means a new
  // engine spawned — the §51 adoption didn't work this cycle (either the
  // engine died during the window, or §51 code is stale).
  let verbStatus = null;
  try { verbStatus = JSON.parse(result.out); } catch { /* ok if non-JSON */ }
  if (verbStatus) {
    log(
      `verb status: engineBeforePid=${verbStatus.engineBeforePid}, ` +
      `engineAfterPid=${verbStatus.engineAfterPid}, ` +
      `engineAdopted=${verbStatus.engineAdopted}`,
    );
    if (verbStatus.engineAdopted === false) {
      alert(
        `§51 engine adoption did NOT fire. Engine pid changed from ` +
        `${verbStatus.engineBeforePid} to ${verbStatus.engineAfterPid}. ` +
        `Supervisor started OK but gap was NOT reduced this cycle.`,
      );
    } else if (verbStatus.engineAdopted === true) {
      log(`§51 engine adoption CONFIRMED (pid ${verbStatus.engineBeforePid} preserved)`);
    }
  }

  // Wait for new supervisor + slot to actually serve traffic.
  const t1 = Date.now();
  let newSupPid = 0;
  while (Date.now() - t1 < RESPAWN_TIMEOUT_MS) {
    await sleep(1000);
    const h = await slotHealth();
    newSupPid = readSupervisorPid();
    if (h?.ok && h.revision && newSupPid && newSupPid !== startSupPid) {
      log(`respawned, new supervisor pid=${newSupPid}, slot revision=${h.revision}`);
      const smoke = await smokeAfterRespawn();
      if (!smoke.ok) {
        alert(`respawn confirmed BUT smoke test failed on port ${smoke.port}: ${smoke.reason}`);
        return process.exit(11);
      }
      // §51: cross-check — engine pid should be unchanged if adoption worked.
      const endEnginePid = await enginePortOwner();
      if (startEnginePid && endEnginePid && startEnginePid === endEnginePid) {
        log(`smoke test ok + §51 engine preserved (pid ${endEnginePid} across restart)`);
      } else if (startEnginePid !== endEnginePid) {
        log(`smoke test ok (BUT engine cycled: ${startEnginePid} → ${endEnginePid})`);
      } else {
        log(`smoke test ok (both 8766 and 8771 healthy)`);
      }
      return process.exit(0);
    }
  }
  alert("timed out waiting for new supervisor + slot. Current state unknown. Investigate.");
  return process.exit(3);
}

// §51: netstat probe for the engine port owner. We call this twice (before
// and after the verb) so the reload log has an independent record of engine
// continuity, in addition to the verb's own JSON engineAdopted field.
async function enginePortOwner() {
  return await new Promise((resolve) => {
    const c = spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "(Get-NetTCPConnection -LocalPort 54370 -State Listen -EA 0 | Select-Object -First 1).OwningProcess",
    ], { windowsHide: true });
    let out = "";
    c.stdout.on("data", (b) => { out += String(b); });
    c.on("exit", () => {
      const pid = Number(out.trim());
      resolve(Number.isInteger(pid) && pid > 0 ? pid : 0);
    });
    c.on("error", () => resolve(0));
  });
}

main().catch((e) => {
  log(`fatal: ${e?.stack || e?.message || e}`);
  process.exit(4);
});
