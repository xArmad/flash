/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * flash.ps1's own functions, loaded from the file and run against a temp
 * folder. The script body (on, off, restart) is never run, so nothing real can
 * be started or stopped.
 *
 *   P1 Flash off removes its proxy from Cursor's settings on ANY port, also
 *      when the engine is dead and cannot say which port it had. Before, the
 *      setting stayed and Cursor kept using a dead proxy.
 *   P2 a proxy the person set up is never removed
 *   P3 a stale pid file that now names another program is not the supervisor
 *      (before, `on` and `off` force-stopped whatever had that pid)
 *   P4 the real supervisor of this folder is still recognised
 *   P5 the ports come from the engine's own record
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const HERE = import.meta.dirname;
const box = fs.mkdtempSync(path.join(os.tmpdir(), "flash-ps1-"));
const settings = path.join(box, "settings.json");
const pidFile = path.join(box, "flash-supervisor.pid");
let failed = 0;
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}

const LOAD = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($env:PROOF_PS1, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw "flash.ps1 does not parse: $($errors[0])" }
foreach ($f in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
  . ([scriptblock]::Create($f.Extent.Text))
}
$root = $env:PROOF_ROOT
$settingsPath = Join-Path $root 'settings.json'
$pidFile = Join-Path $root 'flash-supervisor.pid'
$proxyUrl = 'http://127.0.0.1:54370'
`;

function ps(body, env = {}) {
  const file = path.join(box, "run.ps1");
  fs.writeFileSync(file, `${LOAD}\n${body}\n`);
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], {
      windowsHide: true,
      env: { ...process.env, PROOF_PS1: process.env.PROOF_PS1 || path.join(HERE, "flash.ps1"), PROOF_ROOT: box, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => { out += b; });
    child.stderr.on("data", (b) => { err += b; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error((err || out).trim().slice(0, 300)))));
  });
}
const readSettings = () => JSON.parse(fs.readFileSync(settings, "utf8").replace(/^\ufeff/, ""));
const managed = {
  "http.proxy": "http://127.0.0.1:60579",
  "http.proxyKerberosServicePrincipal": "http://127.0.0.1:60579",
  "http.proxySupport": "on",
  "cursor.general.disableHttp2": true,
  "http.experimental.systemCertificatesV2": true,
};

await check("P1 off removes Flash's proxy on a port nobody can name any more", async () => {
  fs.writeFileSync(settings, JSON.stringify({ ...managed, "editor.fontSize": 14, "window.title": "Zo\u00eb \u2013 \u65e5\u672c" }));
  await ps("Clear-OwnedProxy");
  assert.deepEqual(readSettings(), { "editor.fontSize": 14, "window.title": "Zo\u00eb \u2013 \u65e5\u672c" });
});

await check("P2 a proxy the person set up is left alone", async () => {
  for (const own of [
    { "http.proxy": "http://127.0.0.1:8888" },
    { ...managed, "http.proxy": "http://proxy.example.com:8080" },
  ]) {
    fs.writeFileSync(settings, JSON.stringify(own));
    await ps("Clear-OwnedProxy");
    assert.deepEqual(readSettings(), own);
  }
});

await check("P3 a stale pid file that names another program is not the supervisor", async () => {
  fs.writeFileSync(pidFile, String(process.pid));
  assert.equal(await ps("Get-SupervisorPid"), "0");
});

await check("P4 this folder's supervisor is recognised", async () => {
  const script = path.join(box, "flash-supervisor.mjs");
  fs.writeFileSync(script, "setInterval(() => {}, 1000);");
  const child = spawn(process.execPath, [script], { windowsHide: true, stdio: "ignore" });
  try {
    fs.writeFileSync(pidFile, String(child.pid));
    assert.equal(await ps("Get-SupervisorPid"), String(child.pid));
  } finally {
    child.kill();
  }
});

await check("P5 the ports are the ones the engine recorded", async () => {
  const store = path.join(box, "engine.db");
  const db = new DatabaseSync(store);
  db.exec("CREATE TABLE service_settings (setting_key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER)");
  db.prepare("INSERT INTO service_settings VALUES ('network_ports', ?, 0)").run(JSON.stringify({ proxy_port: 60579, service_port: 60576 }));
  db.close();
  const out = await ps("$root = $env:PROOF_BRIDGE; $p = Get-EnginePorts; \"$($p.service) $($p.proxy)\"", {
    PROOF_BRIDGE: HERE, FLASH_DB: store, FLASH_SERVICE_PORT: "", FLASH_PROXY_PORT: "", FLASH_GOAL_DS_PORT: "",
  });
  assert.equal(out, "60576 60579");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
