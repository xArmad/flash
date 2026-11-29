#!/usr/bin/env node
/**
 * §67d proof — the Flash supervisor's skill-cap keeper.
 * Real watcher + patcher, sandboxed: LOCALAPPDATA / PROGRAMDATA point at a
 * fake Cursor tree under %TEMP%. Nothing live is touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createSkillCapKeeper } from "./skill-cap-keeper.mjs";

const ROOT_BRIDGE = path.dirname(fileURLToPath(import.meta.url));
const SB = fs.mkdtempSync(path.join(os.tmpdir(), "rc-s67d-"));
const LAD = path.join(SB, "lad");
const PD = path.join(SB, "pd");
const DIST = path.join(LAD, "Programs", "Cursor", "resources", "app", "extensions", "cursor-agent-exec", "dist");
const TARGET = path.join(DIST, "main.js");
fs.mkdirSync(DIST, { recursive: true });
fs.writeFileSync(TARGET, "var a=1;function Nv(e){return(0,Re.Ti)(e,1536)}var b=2;");
const env = { ...process.env, LOCALAPPDATA: LAD, PROGRAMDATA: PD, SKILL_CAP_NO_TOAST: "1" };
const PIDFILE = path.join(PD, "reversecursor", "skill-cap-watcher.pid");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = true;
const logs = [];
function check(name, ok, detail) {
  if (!ok) pass = false;
  console.log(`[${ok ? "OK  " : "FAIL"}] ${name}${detail ? "\n       " + detail : ""}`);
}
const readPid = () => { try { return Number(fs.readFileSync(PIDFILE, "utf8").trim()) || 0; } catch { return 0; } };
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
async function waitFor(fn, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(150); } return fn(); }

async function main() {
  console.log(`§67d keeper proof (sandbox ${SB})`);
  const A = createSkillCapKeeper({ root: ROOT_BRIDGE, env, log: (m) => logs.push(m), throttleMs: 500 });

  // K1 spawn
  const r1 = A.tick();
  const gotPid = await waitFor(() => readPid() === A.childPid && A.childPid > 0);
  const patched = await waitFor(() => fs.readFileSync(TARGET, "utf8").includes("return(0,Re.Ti)(e,9e15)"));
  check("K1 tick spawns the watcher; it writes its pidfile and patches", r1 === "spawned" && gotPid && patched, `r=${r1} child=${A.childPid} pidfile=${readPid()}`);

  // K2 no double spawn
  const r2 = A.tick();
  check("K2 second tick does not spawn again", r2 === "own", `r=${r2}`);

  // K3 a new supervisor adopts
  const B = createSkillCapKeeper({ root: ROOT_BRIDGE, env, log: (m) => logs.push(m), throttleMs: 500 });
  const r3 = B.tick();
  check("K3 a second keeper (new supervisor) adopts the live watcher", r3 === "adopted" && B.adoptedPid === A.childPid, `r=${r3} adopted=${B.adoptedPid}`);

  // K4 adopter's stop (Flash off) ends a watcher it did not spawn
  const pidBefore = A.childPid;
  B.stop();
  const gone = await waitFor(() => !alive(pidBefore) && readPid() === 0, 8000);
  check("K4 stop() via stopfile ends an adopted watcher (Flash off)", gone, `alive=${alive(pidBefore)} pidfile=${readPid()}`);

  // K5 respawn after death
  await sleep(600);
  const r5 = A.tick();
  const back = await waitFor(() => readPid() === A.childPid && A.childPid > 0 && A.childPid !== pidBefore);
  check("K5 after the watcher dies, the next tick starts a new one", r5 === "spawned" && back, `r=${r5} new=${A.childPid}`);
  const stray = fs.existsSync(path.join(PD, "reversecursor", "skill-cap-watcher.stop"));
  check("K5 the new watcher cleared the old stopfile", !stray);

  // K6 own stop
  const p6 = A.childPid;
  A.stop();
  check("K6 stop() ends the own child", await waitFor(() => !alive(p6), 8000));
  try { fs.unlinkSync(path.join(PD, "reversecursor", "skill-cap-watcher.stop")); } catch {}

  // K7 throttle + hidden + never throws (fake spawn)
  let calls = 0; let opts = null;
  const fakeSpawn = (cmd, args, o) => { calls++; opts = o; return { pid: 999999, exitCode: 0, killed: false, on() {} }; };
  const C = createSkillCapKeeper({ root: ROOT_BRIDGE, env, spawn: fakeSpawn, throttleMs: 60_000 });
  C.tick(); C.tick(); C.tick();
  check("K7 a watcher that keeps exiting is spawned at most once per throttle window", calls === 1, `calls=${calls}`);
  check("K7 spawn is hidden, not detached", opts?.windowsHide === true && !opts?.detached && opts?.stdio === "ignore", JSON.stringify(opts && { windowsHide: opts.windowsHide, detached: opts.detached, stdio: opts.stdio }));
  const D = createSkillCapKeeper({ root: ROOT_BRIDGE, env, spawn: () => { throw new Error("boom"); }, log: (m) => logs.push(m) });
  let threw = false; let r8;
  try { r8 = D.tick(); } catch { threw = true; }
  check("K8 a spawn failure never throws into the supervisor", !threw && r8 === "error", `r=${r8}`);

  // K9 supervisor wiring
  const sup = fs.readFileSync(path.join(ROOT_BRIDGE, "flash-supervisor.mjs"), "utf8");
  const syn = spawnSync(process.execPath, ["--check", path.join(ROOT_BRIDGE, "flash-supervisor.mjs")], { encoding: "utf8" });
  check("K9 flash-supervisor.mjs parses", syn.status === 0, syn.stderr.trim());
  check("K9 supervisor ticks the keeper in its 5 s loop and stops it on shutdown",
    /if \(!stopping\) skillCap\.tick\(\);/.test(sup) && /skillCap\.stop\(\)/.test(sup) && /children\.add\(c\)/.test(sup));

  try { fs.rmSync(SB, { recursive: true, force: true }); } catch {}
  console.log(pass ? "PASS" : "FAIL");
  return pass ? 0 : 1;
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
