/**
 * @proof-kind offline
 *
 * Flash's logs stay bounded. Drives the real rotateLog and openEngineLog.
 *
 * The earlier version of this proof tested its own copy of the rotation, so it
 * stayed green while the live code path was unreachable: the slot log was only
 * checked when the supervisor started, and engine-stderr.log reached 440 MB.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openEngineLog } from "./engine-health.mjs";
import { rotateLog } from "./log-rotate.mjs";

let failed = 0;
function check(name, run) {
  try { run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}

const box = fs.mkdtempSync(path.join(os.tmpdir(), "flash-rotate-"));
const log = path.join(box, "a.log");
const limits = { maxBytes: 100, keep: 3 };

check("L1 a log under the limit, or no log at all, is left alone", () => {
  assert.equal(rotateLog(log, limits), false);
  fs.writeFileSync(log, "small");
  assert.equal(rotateLog(log, limits), false);
  assert.deepEqual(fs.readdirSync(box), ["a.log"]);
});

check("L2 a log over the limit moves aside whole, newest first, at most three copies", () => {
  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(log, `${i}`.repeat(101));
    assert.equal(rotateLog(log, limits), true);
    assert.equal(fs.existsSync(log), false);
  }
  assert.deepEqual(fs.readdirSync(box).sort(), ["a.log.1", "a.log.2", "a.log.3"]);
  assert.deepEqual([1, 2, 3].map((n) => fs.readFileSync(`${log}.${n}`, "utf8")[0]), ["6", "5", "4"]);
});

check("L3 the engine's own output starts a new file once the old one is large", () => {
  const file = path.join(box, "engine-stderr.log");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 51 * 1024 * 1024);
  const fd = openEngineLog(box);
  fs.writeSync(fd, "started\n");
  fs.closeSync(fd);
  assert.equal(fs.readFileSync(file, "utf8"), "started\n");
  assert.equal(fs.statSync(`${file}.1`).size, 51 * 1024 * 1024);
});

fs.rmSync(box, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
