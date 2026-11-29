#!/usr/bin/env node
/**
 * §67c/§67e proof — the Flash panel shows whether the skill patch is on,
 * and why not. No toast (owner, 01:56: "it doesn't need to fucking alert
 * me, i just want a status like on the flash controls").
 *
 * Real watcher + patcher + flash-switch/control.js against a fake Cursor
 * tree under %TEMP% (LOCALAPPDATA / PROGRAMDATA overridden).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { skillCapStatus, skillCapLine, panelHtml } = require("./flash-switch/control.js");
const WATCHER = path.join(SELF_DIR, "skill-cap-watcher.mjs");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rc-s67e-"));
const LAD = path.join(ROOT, "lad");
const PD = path.join(ROOT, "pd");
const DIST = path.join(LAD, "Programs", "Cursor", "resources", "app", "extensions", "cursor-agent-exec", "dist");
const TARGET = path.join(DIST, "main.js");
const STATE = path.join(PD, "reversecursor");
const REASON = path.join(STATE, "skill-cap-watcher.reason.json");
const LOG = path.join(STATE, "skill-cap-watcher.log");
const PIDFILE = path.join(STATE, "skill-cap-watcher.pid");
fs.mkdirSync(DIST, { recursive: true });

const UNPATCHED = "var a=1;function Nv(e){return(0,Re.Ti)(e,1536)}var b=2;";
const UNKNOWN = "var a=1;function Nv(e){return(0,Re.Ti)(e,2048)}var b=2;";
const env = { ...process.env, LOCALAPPDATA: LAD, PROGRAMDATA: PD };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = true;
function check(name, ok, detail) {
  if (!ok) pass = false;
  console.log(`[${ok ? "OK  " : "FAIL"}] ${name}${detail ? "\n       " + detail : ""}`);
}
const once = () => spawnSync(process.execPath, [WATCHER, "--once"], { env, encoding: "utf8", windowsHide: true });
const offLines = () => { try { return fs.readFileSync(LOG, "utf8").split(/\r?\n/).filter((l) => / off patch not applied /.test(l)); } catch { return []; } };
const readReason = () => { try { return JSON.parse(fs.readFileSync(REASON, "utf8")); } catch { return null; } };
function setFile(body, mtimeSec) { fs.writeFileSync(TARGET, body); if (mtimeSec) fs.utimesSync(TARGET, mtimeSec, mtimeSec); }
const status = () => skillCapStatus(env);

async function main() {
  console.log(`§67e status proof (sandbox ${ROOT})`);

  // R1 unknown code -> reason recorded, panel says Off with the reason
  setFile(UNKNOWN, 1_700_000_000);
  let r = once();
  check("R1 --once fails on changed Cursor code", r.status !== 0, `exit=${r.status}`);
  check("R1 reason file says signature-not-found", readReason()?.error === "signature-not-found");
  let s = status();
  let line = skillCapLine(s);
  check("R1 panel line: Off + plain reason, red", s.patch === "unknown" && /Skill patch: Off\. Skill descriptions are cut at 1536 characters\. Reason: a Cursor update changed the code the patch looks for\./.test(line) && /class="[^"]*\bwarn\b[^"]*"/.test(line), line);

  // R2 dedupe
  once();
  check("R2 same file again: one log line", offLines().length === 1, `lines=${offLines().length}`);

  // R3 fixed -> reason cleared, panel On (watcher not running -> warn)
  setFile(UNPATCHED);
  r = once();
  check("R3 known code: patched, reason cleared", r.status === 0 && !fs.existsSync(REASON));
  s = status();
  line = skillCapLine(s);
  check("R3 panel line without a watcher: On, but not being watched", s.patch === "on" && !s.watching && /On, but not being watched/.test(line), line);

  // R4 daemon running -> On, watched, not red
  const child = spawn(process.execPath, [WATCHER], { env, stdio: "ignore", windowsHide: true });
  let ok = false;
  for (let i = 0; i < 40 && !ok; i++) { await sleep(250); ok = status().watching; }
  line = skillCapLine(status());
  check("R4 panel line with the watcher alive: On, full length, not red", ok && /Skill patch: On\. Full-length/.test(line) && !/warn/.test(line), line);

  // R5 the line is in the panel even when Flash is off (error replaces the rest)
  const html = panelHtml({ on: false, control: null, error: "Flash is off.", nonce: "n", skillCap: status() });
  check("R5 panel HTML carries the line when Flash is off", /Skill patch: On\./.test(html));
  const htmlNo = panelHtml({ on: true, control: null, error: "", nonce: "n" });
  check("R5 panel without skillCap renders and has no line", !/Skill patch/.test(htmlNo));

  // R6 no toast code left anywhere in the watcher
  const src = fs.readFileSync(WATCHER, "utf8");
  check("R6 watcher has no toast / powershell call", !/Toast|powershell/i.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")));

  spawnSync(process.execPath, [WATCHER, "--stop"], { env, encoding: "utf8", windowsHide: true });
  for (let i = 0; i < 30 && fs.existsSync(PIDFILE); i++) await sleep(200);
  try { child.kill(); } catch {}
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {}
  console.log(pass ? "PASS" : "FAIL");
  return pass ? 0 : 1;
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
