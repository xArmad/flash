// @proof-kind offline
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loginWindowArgs, cookieFileHasSession } from "./claude-login.mjs";

const args = loginWindowArgs("C:\\flash-login-test");
assert.equal(args.some((arg) => arg.startsWith("--app=https://claude.ai/login")), true);
assert.equal(args.some((arg) => arg.includes("inspect")), false);
assert.equal(args.some((arg) => arg.includes("remote-debugging")), false);

const dir = mkdtempSync(join(tmpdir(), "flash-cktest-"));
const dbPath = join(dir, "Cookies");
const db = new DatabaseSync(dbPath);
db.exec("create table cookies (host_key text, name text, encrypted_value blob)");
db.prepare("insert into cookies (host_key, name, encrypted_value) values (?, ?, ?)").run(".claude.ai", "sessionKey", Buffer.from([1]));
db.close();
assert.equal(cookieFileHasSession(dbPath), true);
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ loginUrl: true, noInspect: true, noDebugSwitch: true, sessionName: true }));
