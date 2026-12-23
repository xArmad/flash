/**
 * @proof-kind offline
 *
 * shrink-db.mjs on throwaway databases: nothing is lost, and whatever goes
 * wrong leaves the original in place.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as shrinker from "./shrink-db.mjs";

const { shrinkDatabase, undoShrink } = shrinker;

if (process.argv[2] === "writer") {
  const db = new DatabaseSync(process.argv[3]);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA wal_autocheckpoint = 0; CREATE TABLE chats(id INTEGER PRIMARY KEY, body BLOB)");
  const put = db.prepare("INSERT INTO chats(body) VALUES (?)");
  for (let i = 0; i < 20; i += 1) put.run(Buffer.alloc(100_000, i));
  console.log("ready");
  setInterval(() => put.run(Buffer.alloc(1000)), 5);
  await new Promise(() => {});
}

const box = fs.mkdtempSync(path.join(os.tmpdir(), "flash-shrink-"));
let failed = 0;
function check(name, run) {
  try { run(); console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`); }
}

let made = 0;
/** A database in the engine's journal mode, mostly empty pages, with 50 rows left. */
function database() {
  const file = path.join(box, `db-${(made += 1)}.db`);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA user_version = 7;");
  db.exec("CREATE TABLE logs(id TEXT PRIMARY KEY, body BLOB); CREATE TABLE chats(id INTEGER PRIMARY KEY, text TEXT); CREATE INDEX by_text ON chats(text);");
  const log = db.prepare("INSERT INTO logs VALUES (?, ?)");
  for (let i = 0; i < 200; i += 1) log.run(`log-${i}`, Buffer.alloc(20_000, i));
  const chat = db.prepare("INSERT INTO chats VALUES (?, ?)");
  for (let i = 0; i < 50; i += 1) chat.run(i, `chat ${i}`);
  db.exec("DELETE FROM logs");
  return { file, db };
}
const chats = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT id, text FROM chats ORDER BY id").all().map((row) => `${row.id}:${row.text}`); }
  finally { db.close(); }
};

const beside = (file) => fs.readdirSync(box).filter((name) => name.startsWith(path.basename(file)));
/** Adds a row the way a killed engine leaves it: only in the log. */
function killedWhileSaving(file, id, text) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");
  db.prepare("INSERT INTO chats VALUES (?, ?)").run(id, text);
  for (const part of ["", "-wal"]) fs.copyFileSync(`${file}${part}`, path.join(box, `held${part}`));
  db.close();
  for (const part of ["", "-wal"]) fs.renameSync(path.join(box, `held${part}`), `${file}${part}`);
}

check("D1 the empty space goes, every row stays, and the original is kept beside it", () => {
  const { file, db } = database();
  db.close();
  const want = chats(file);
  const { before, after } = shrinkDatabase(file);
  assert.ok(before > 3_000_000 && after < 100_000, `${before} -> ${after}`);
  assert.equal(want.length, 50);
  assert.deepEqual(chats(file), want);
  assert.deepEqual(chats(`${file}.before-shrink`), want);
  const small = new DatabaseSync(file);
  assert.equal(small.prepare("PRAGMA user_version").get().user_version, 7);
  assert.equal(small.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'by_text'").get().n, 1);
  small.close();
  assert.deepEqual(beside(file).filter((name) => /shrunk/.test(name)), []);
  shrinker.dropOriginal(file);
  assert.deepEqual(beside(file).filter((name) => /before-shrink/.test(name)), []);
  assert.deepEqual(chats(file), want);
});

check("D2 rows a killed engine left only in its log are kept", () => {
  const { file, db } = database();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");
  db.exec("INSERT INTO chats VALUES (999, 'last words')");
  const killed = path.join(box, "killed.db");
  fs.copyFileSync(file, killed);
  fs.copyFileSync(`${file}-wal`, `${killed}-wal`);
  db.close();
  shrinkDatabase(killed);
  assert.ok(chats(killed).includes("999:last words"));
  assert.equal(fs.existsSync(`${killed}-wal`), false, "an old log beside the new file");
});

check("D3 a database that is in use is left alone", () => {
  const { file, db } = database();
  assert.throws(() => shrinkDatabase(file, { waitMs: 300 }), /has the database open/);
  db.exec("INSERT INTO chats VALUES (1000, 'still works')");
  db.close();
  // Listed before the read below: a read-only reader leaves its own log files.
  assert.deepEqual(beside(file), [path.basename(file)]);
  assert.ok(chats(file).includes("1000:still works"));
});

check("D4 an earlier original is never overwritten", () => {
  const { file, db } = database();
  db.close();
  fs.writeFileSync(`${file}.before-shrink`, "the only good copy");
  assert.throws(() => shrinkDatabase(file), /earlier shrink/);
  assert.equal(fs.readFileSync(`${file}.before-shrink`, "utf8"), "the only good copy");
  assert.equal(chats(file).length, 50);
});

check("D5 a shrink can be undone, and undoing nothing does nothing", () => {
  const { file, db } = database();
  db.close();
  const { before } = shrinkDatabase(file);
  assert.equal(undoShrink(file), true);
  assert.equal(fs.statSync(file).size, before);
  assert.equal(fs.existsSync(`${file}.before-shrink`), false);
  assert.equal(chats(file).length, 50);
  assert.equal(undoShrink(file), false);
  assert.equal(chats(file).length, 50);
});

// 2026-12-23: Windows calls a stopped program gone at once, but its files stay
// held for a moment, and the first read then fails with "disk I/O error".
const refused = [];
for (let round = 0; round < 5; round += 1) {
  const file = path.join(box, `stopped-${round}.db`);
  const writer = spawn(process.execPath, ["--no-warnings", process.argv[1], "writer", file], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => writer.stdout.once("data", resolve));
  process.kill(writer.pid);
  try { shrinkDatabase(file); } catch (error) { refused.push(error.message); }
}
check("D6 the files of a program stopped a moment ago are waited for", () => assert.deepEqual(refused, []));

// 2026-12-23 17:42Z: 0.85 s after the engine was stopped, opening its database
// gave "unable to open database file"; 13 ms later nobody held it. SQLite itself
// retries a held file for about a second, so this one is held for three.
{
  const { file, db } = database();
  db.close();
  const hold = `$f = [IO.File]::Open('${file}', 'Open', 'ReadWrite', 'None'); 'held'; Start-Sleep -Milliseconds 3000; $f.Close()`;
  const holder = spawn("powershell", ["-NoProfile", "-Command", hold], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  check("D7 a database nobody may open for a moment is waited for", () => {
    shrinkDatabase(file);
    assert.equal(chats(file).length, 50);
  });
  await new Promise((resolve) => (holder.exitCode === null ? holder.once("exit", resolve) : resolve()));
}

check("D8 undoing brings back the original with its own log, and nothing of the new file's", () => {
  const { file, db } = database();
  db.close();
  shrinkDatabase(file);
  killedWhileSaving(file, 2000, "written by the engine that failed");
  killedWhileSaving(`${file}.before-shrink`, 999, "last words");
  assert.equal(undoShrink(file), true);
  assert.deepEqual(beside(file).filter((name) => /shrunk|before-shrink/.test(name)), []);
  const rows = chats(file);
  assert.equal(rows.length, 51);
  assert.ok(rows.includes("999:last words"));
});

fs.rmSync(box, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : "ALL GREEN");
process.exitCode = failed ? 1 : 0;
