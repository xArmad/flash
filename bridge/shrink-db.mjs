#!/usr/bin/env node
/**
 * Rewrite the engine's database without its empty space.
 *
 * SQLite keeps the pages of deleted rows in the file: after the November 2026
 * request logs were deleted, 82 of 87 GB were empty.
 *
 * Only for a stopped engine; `_swap_engine_idle.mjs --shrink-db` runs it then.
 * The copy is checked before it takes the original's place, and the original
 * stays beside it as `<file>.before-shrink` until the caller removes it. Any
 * failure leaves the original where it was.
 *
 *   node bridge/shrink-db.mjs <database>
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { renameWithRetry } from "./atomic-json.mjs";

const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const pragma = (db, name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];

/**
 * The last connection to close empties the write-ahead log and deletes it, so a
 * log that stays means another program has the database open. A log left beside
 * the new file would also corrupt it.
 *
 * A program stopped a moment ago can still hold its files, and reading them then
 * is an I/O error (SQLite's code 10) that passes.
 */
function closeLog(file, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let reason = "another program has the database open";
    try {
      const db = new DatabaseSync(file);
      try { db.prepare("SELECT COUNT(*) FROM sqlite_master").get(); } finally { db.close(); }
      if (!fs.existsSync(`${file}-wal`)) return;
    } catch (error) {
      if ((error?.errcode & 0xff) !== 10) throw error;
      reason = error.message;
    }
    if (Date.now() >= deadline) throw new Error(reason);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

function assertSame(from, copy) {
  const check = pragma(copy, "quick_check");
  if (check !== "ok") throw new Error(`the copy is damaged: ${check}`);
  const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  const names = tables(from);
  if (names.join() !== tables(copy).join()) throw new Error("the copy has other tables");
  for (const name of names) {
    const count = (db) => db.prepare(`SELECT COUNT(*) AS n FROM ${quote(name)}`).get().n;
    const [want, got] = [count(from), count(copy)];
    if (want !== got) throw new Error(`the copy has ${got} of ${want} rows in ${name}`);
  }
}

/** Returns the sizes in bytes. Throws, with the original in place, when anything is off. */
export function shrinkDatabase(file, { waitMs = 10_000 } = {}) {
  const copy = `${file}.shrunk`;
  const old = `${file}.before-shrink`;
  if (fs.existsSync(old)) throw new Error(`${old} is left from an earlier shrink; check it and delete it first`);
  fs.rmSync(copy, { force: true });
  closeLog(file, waitMs);

  const before = fs.statSync(file).size;
  try {
    // Holds the write lock, so nothing is saved that the copy would miss.
    const lock = new DatabaseSync(file);
    try {
      lock.exec(`PRAGMA busy_timeout = ${waitMs}`);
      lock.exec("BEGIN IMMEDIATE");
      const needed = (pragma(lock, "page_count") - pragma(lock, "freelist_count")) * pragma(lock, "page_size");
      const disk = fs.statfsSync(path.dirname(file));
      if (disk.bavail * disk.bsize < needed * 1.2) throw new Error(`the copy needs ${needed} bytes and the disk is too full`);
      const from = new DatabaseSync(file, { readOnly: true });
      try {
        from.prepare("VACUUM INTO ?").run(copy);
        const made = new DatabaseSync(copy, { readOnly: true });
        try { assertSame(from, made); } finally { made.close(); }
      } finally {
        from.close();
      }
    } finally {
      lock.close();
    }
    closeLog(file, waitMs);
    renameWithRetry(file, old, waitMs);
    try {
      renameWithRetry(copy, file, waitMs);
    } catch (error) {
      renameWithRetry(old, file, waitMs);
      throw error;
    }
  } catch (error) {
    fs.rmSync(copy, { force: true });
    throw error;
  }
  return { before, after: fs.statSync(file).size };
}

/** Put the original back in place of the shrunk file. False when there is none. */
export function undoShrink(file, { waitMs = 10_000 } = {}) {
  const old = `${file}.before-shrink`;
  if (!fs.existsSync(old)) return false;
  closeLog(file, waitMs);
  renameWithRetry(old, file, waitMs);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!process.argv[2]) {
    console.error("usage: node bridge/shrink-db.mjs <database>");
    process.exitCode = 64;
  } else {
    try {
      const { before, after } = shrinkDatabase(path.resolve(process.argv[2]));
      console.log(`${(before / 2 ** 30).toFixed(2)} GB -> ${(after / 2 ** 30).toFixed(2)} GB`);
    } catch (error) {
      console.error(error?.message || String(error));
      process.exitCode = 1;
    }
  }
}
