/**
 * @proof-kind offline
 *
 * A restarted supervisor must find the engine that is already running, on
 * whatever port it bound, instead of starting a second one beside it.
 *
 * The earlier version of this proof tested its own copy of the lookup and
 * required the literal 54370, so it stayed green while the live engine ran on
 * 60579 and every supervisor restart left it unwatched.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { findEnginePid, processName } from "./engine-health.mjs";
import { engineBoundPorts } from "./engine-port.mjs";

let failed = 0;
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}

const box = fs.mkdtempSync(path.join(os.tmpdir(), "flash-adopt-"));
const store = path.join(box, "engine.db");
const db = new DatabaseSync(store);
db.exec("CREATE TABLE service_settings (setting_key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER)");
db.prepare("INSERT INTO service_settings VALUES ('network_ports', ?, 0)").run(JSON.stringify({ proxy_port: 60579, service_port: 60576 }));
db.close();

const table = [
  "  TCP    127.0.0.1:8766         0.0.0.0:0              LISTENING       95532",
  "  TCP    127.0.0.1:60576        0.0.0.0:0              LISTENING       21180",
  "  TCP    127.0.0.1:60579        0.0.0.0:0              LISTENING       21180",
  "  TCP    127.0.0.1:60579        127.0.0.1:58856        ESTABLISHED     21180",
].join("\r\n");
const names = { 21180: "cursor-byok-desktop.exe", 95532: "node.exe" };
const find = (ports, { text = table, nameOf = async (pid) => names[pid] || "" } = {}) =>
  findEnginePid(ports, { run: async () => text, nameOf });

await check("E1 an engine on the ports it recorded is found", async () => {
  const ports = await engineBoundPorts({ FLASH_DB: store });
  assert.deepEqual(ports, { service: 60576, proxy: 60579 });
  assert.equal(await find(Object.values(ports)), 21180);
});

await check("E2 another program on the engine's port is not the engine", async () => {
  assert.equal(await find([60579], { nameOf: async () => "notepad.exe" }), 0);
  assert.equal(await find([8766]), 0);
});

await check("E3 no listener, or no answer from netstat, means no engine", async () => {
  assert.equal(await find([54370]), 0);
  assert.equal(await find([60579], { text: "" }), 0);
});

await check("E4 the process name is matched in any letter case, and netstat in any language", async () => {
  assert.equal(await find([60579], { nameOf: async () => "CURSOR-BYOK-DESKTOP.EXE" }), 21180);
  assert.equal(await find([60579], { text: table.replaceAll("LISTENING", "ABH\u00d6REN") }), 21180);
});

await check("E5 without a store, the ports a new engine binds are used", async () => {
  assert.deepEqual(await engineBoundPorts({ FLASH_DB: path.join(box, "missing.db") }), { service: 56374, proxy: 54370 });
});

await check("E6 the real process lookup names this process and not a dead one", async () => {
  assert.match(await processName(process.pid), /^node/i);
  assert.equal(await processName(0), "");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
