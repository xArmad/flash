/**
 * §74 2026-11-07 — one lock for every Flash patcher that rewrites Cursor's
 * workbench bundle (workbench.desktop.main.js, ~47 MB).
 *
 * patch-chat-usage-strip.mjs and patch-context-usage.mjs each read the whole
 * bundle, append their code, and write it back. The extension started both at
 * once on every window activation (and once per open window). The last writer
 * won and dropped the other patch; a read that overlapped the other's
 * truncate-then-write would append to a partial bundle and save it, which
 * breaks Cursor's UI. Holding this lock around read -> write serializes them
 * across processes. A lock older than STALE_MS (a killed patcher) is taken over.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LOCK_PATH = path.join(os.tmpdir(), "flash-workbench-patch.lock");
const STALE_MS = 2 * 60 * 1000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs fn() while holding the workbench lock; returns fn's result. Throws if it waits longer than timeoutMs. */
export function withWorkbenchLock(fn, { timeoutMs = 60_000, lockPath = LOCK_PATH } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > STALE_MS) { fs.rmSync(lockPath, { force: true }); continue; }
      } catch { continue; /* released between open and stat */ }
      if (Date.now() > deadline) throw new Error(`workbench patch lock busy (${lockPath})`);
      sleepSync(150);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* removed by a stale takeover */ }
  }
}
