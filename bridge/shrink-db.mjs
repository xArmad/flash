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
const originalOf = (file) => `${file}.before-shrink`;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The file, its log, and the index of the log (SQLite rebuilds that one). */
const PARTS = ["", "-wal", "-shm"];
const remove = (file) => PARTS.forEach((part) => fs.rmSync(`${file}${part}`, { force: true }));

/**
 * Opens the database with the write lock, so nothing is saved that the copy
 * would miss. Every refusal is waited out, whatever its code: a program stopped
 * a moment ago still holds its files, and on 2026-12-23 that was "disk I/O
 * error" once and "unable to open database file" the next time.
 */
function openLocked(file, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    let db;
    try {
      db = new DatabaseSync(file);
      db.exec("BEGIN IMMEDIATE");
      return db;
    } catch (error) {
      db?.close();
      if (Date.now() >= deadline) throw error;
      pause(200);
    }
  }
}

/**
 * Renames the database, with its log if it has one: rows a killed engine saved
 * last are only there, and a log left behind would corrupt the next file of that
 * name. Windows refuses to rename a file SQLite has open, so this is also the
 * check that no other program uses it.
 */
function moveDatabase(from, to, waitMs) {
  try {
    renameWithRetry(from, to, waitMs);
  } catch (error) {
    throw new Error(`another program has the database open (${error.code || error.message})`);
  }
  try {
    if (fs.existsSync(`${from}-wal`)) renameWithRetry(`${from}-wal`, `${to}-wal`, waitMs);
    fs.rmSync(`${from}-shm`, { force: true });
  } catch (error) {
    if (fs.existsSync(`${to}-wal`)) renameWithRetry(`${to}-wal`, `${from}-wal`, waitMs);
    renameWithRetry(to, from, waitMs);
    throw error;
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
  const original = originalOf(file);
  if (PARTS.some((part) => fs.existsSync(`${original}${part}`))) {
    throw new Error(`${original} is left from an earlier shrink; check it and delete it first`);
  }
  const before = fs.statSync(file).size;
  remove(copy);
  try {
    const lock = openLocked(file, waitMs);
    try {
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
    moveDatabase(file, original, waitMs);
    try {
      moveDatabase(copy, file, waitMs);
    } catch (error) {
      moveDatabase(original, file, waitMs);
      throw error;
    }
  } catch (error) {
    remove(copy);
    throw error;
  }
  return { before, after: fs.statSync(file).size };
}

/** Put the original back in place of the shrunk file. False when there is none. */
export function undoShrink(file, { waitMs = 10_000 } = {}) {
  const original = originalOf(file);
  if (!fs.existsSync(original)) return false;
  const discarded = `${file}.shrunk`;
  remove(discarded);
  moveDatabase(file, discarded, waitMs);
  moveDatabase(original, file, waitMs);
  remove(discarded);
  return true;
}

/** The shrunk file works: the original is no longer needed. */
export function dropOriginal(file) {
  remove(originalOf(file));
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
