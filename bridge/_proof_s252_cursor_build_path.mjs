/**
 * @proof-kind offline
 * #252 - every Cursor patch lands in the build that actually runs
 *
 * Measured 2026-12-16: Cursor 3.33.34 updated itself into
 * `%LOCALAPPDATA%\Programs\cursor\_\` and runs from there, while
 * `Programs\cursor\resources\app` kept the old 3.33.23 build. Every patcher and
 * both status checks read and wrote that old copy, so the subagent effort fix
 * was "applied" twice and never loaded. This drives `cursorAppRoot` against
 * fake installs, and checks the real one when Cursor is installed here.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed += 1; console.log(`PASS ${name}`); } catch (error) { process.exitCode = 1; console.log(`FAIL ${name} - ${error.message}`); }
};

delete process.env.FLASH_CURSOR_APP;
const lib = await import("./cursor-patch-lib.mjs");
const control = createRequire(import.meta.url)("./flash-switch/control.js");

const box = fs.mkdtempSync(path.join(os.tmpdir(), "s252-"));
const base = path.join(box, "Programs", "cursor");
const app = (rel, version) => {
  const dir = path.join(base, rel, "resources", "app");
  fs.mkdirSync(path.join(dir, "extensions", "cursor-agent-exec", "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
  return dir;
};

check("P1 the running Cursor.exe's own build wins over every other copy", () => {
  const old = app("", "3.33.23");
  const current = app("_", "3.33.34");
  assert.equal(lib.cursorAppRoot({ running: [path.join(base, "_", "Cursor.exe")], base }), current);
  assert.equal(lib.cursorAppRoot({ running: [path.join(base, "Cursor.exe")], base }), old, "a Cursor really running from the top folder is still honoured");
});

check("P2 with no process to ask, the newer build wins (the layout measured live)", () => {
  assert.equal(lib.cursorAppRoot({ running: [], base }), path.join(base, "_", "resources", "app"));
});

check("P2b a Cursor running outside the configured install is ignored (sandboxes stay sandboxed)", () => {
  const elsewhere = path.join(box, "real", "Programs", "cursor", "_", "Cursor.exe");
  fs.mkdirSync(path.join(path.dirname(elsewhere), "resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(elsewhere), "resources", "app", "package.json"), JSON.stringify({ version: "9.9.9" }));
  assert.equal(lib.cursorAppRoot({ running: [elsewhere], base }), path.join(base, "_", "resources", "app"));
});

check("P3 an install with only the top folder still resolves there", () => {
  const solo = path.join(box, "solo", "Programs", "cursor");
  const dir = path.join(solo, "resources", "app");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "3.40.0" }));
  assert.equal(lib.cursorAppRoot({ running: [], base: solo }), dir);
});

check("P4 versions compare numerically, not as text (3.33.9 < 3.33.34)", () => {
  assert.ok(lib.compareVersions("3.33.34", "3.33.9") > 0);
  assert.ok(lib.compareVersions("3.4.0", "3.33.0") < 0);
});

check("P5 the panel's status check reads the same build as the patchers", () => {
  const env = { LOCALAPPDATA: box, PROGRAMDATA: path.join(box, "pd") };
  const current = path.join(base, "_", "resources", "app", "extensions", "cursor-agent-exec", "dist", "main.js");
  fs.writeFileSync(current, "var a;function Hx(e){return(0,Le.Ti)(e,9e15)}var b;");
  fs.writeFileSync(path.join(base, "resources", "app", "extensions", "cursor-agent-exec", "dist", "main.js"), "function Nv(e){return(0,Re.Ti)(e,1536)}");
  assert.equal(control.skillCapStatus(env).patch, "on", "the panel must report the running build, whatever the helper is named");
});

check("P6 no patcher or status check names a fixed Cursor folder any more", () => {
  const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  for (const f of ["patch-child-effort.mjs", "patch-long-turns.mjs", "patch-chat-usage-strip.mjs", "patch-context-usage.mjs", "patch-skill-desc-cap.mjs", "flash-switch/control.js", "flash.ps1"]) {
    const src = fs.readFileSync(path.join(here, f), "utf8");
    assert.ok(!/"Programs",\s*"Cursor",\s*"resources"/.test(src) && !/Programs\\Cursor\\resources/.test(src), `${f} still hardcodes Programs\\Cursor\\resources`);
  }
});

const live = lib.defaultInstallBase();
if (process.platform === "win32" && fs.existsSync(live)) {
  check("P7 on this machine, the resolved build is the one Cursor runs from", () => {
    const running = lib.runningCursorExes();
    const root = lib.cursorAppRoot();
    if (running.length) assert.equal(path.dirname(path.dirname(root)).toLowerCase(), path.dirname(running[0]).toLowerCase());
    assert.ok(fs.existsSync(path.join(root, "out", "vs", "workbench", "workbench.desktop.main.js")), `no workbench under ${root}`);
  });
} else {
  console.log("(not run: Cursor is not installed here) P7");
}

fs.rmSync(box, { recursive: true, force: true });
if (!process.exitCode) console.log(`all ${passed} checks passed`);
