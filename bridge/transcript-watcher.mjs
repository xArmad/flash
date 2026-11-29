#!/usr/bin/env node
/**
 * bridge/transcript-watcher.mjs — §70b 2026-11-07
 *
 * Owner, 2026-11-07 06:34 UTC-6:
 *   > Obviously, what tf are you waiting for? I don't use CLI tools [...]
 *   > I don't want a bandage, I want a system fix. And plus that's what
 *   > you should've been doing already, that's the whole point of
 *   > revert + prompt override bro
 *
 * System fix: when Cursor's UI removes a chat from its live index at
 * `~/.cursor/chats/<workspaceHash>/<chatId>/`, we immediately shred the
 * persisted transcript at
 * `~/.cursor/projects/<proj>/agent-transcripts/<chatId>/`. UI-delete →
 * disk-delete, with no CLI step from the owner.
 *
 * ---------------------------------------------------------------------------
 * The key discriminator (DO NOT REMOVE)
 *
 * Cursor's chats index does TWO distinct things that both make a
 * subdirectory disappear:
 *
 *  1. Owner clicks "Delete chat" in the UI →
 *     ~/.cursor/chats/<hash>/<chatId>/  is removed.
 *     The <hash> folder stays (other chats are still in it).
 *     → THIS is what we shred.
 *
 *  2. Owner closes the workspace / opens a different project →
 *     ~/.cursor/chats/<hash>/  (the whole folder) is removed.
 *     All chatId children vanish together.
 *     → THIS IS NOT A DELETE. We MUST NOT shred. The owner is likely
 *       still using those chats in another session. Treat as "workspace
 *       close" and quietly drop them from the snapshot without touching
 *       disk.
 *
 * Mixing these two up would wipe every chat of every project the owner
 * ever worked on, the moment they switched workspaces. The rescan()
 * function enforces the discriminator with a single if-guard; the proof
 * nails it as test T2.
 *
 * ---------------------------------------------------------------------------
 * Hop map (user_rule 2026-10-25)
 *
 *  1. Cursor resends: rescan is idempotent. Second pass finds the already-
 *     removed chat gone from both snapshots, nothing to do. Closed.
 *  2. Concurrent cook: fs.watch may deliver bursts during a rename. We
 *     debounce 500 ms so a rapid add/remove pair collapses into one
 *     rescan. Closed.
 *  3. Worker dies: the watcher is started by the slot and respawns with
 *     it. §74d: every snapshot is saved to `stateFile`; at start the saved
 *     snapshot is diffed against the index with the SAME discriminator
 *     (diffForShredding), so a chat deleted while the slot was down is
 *     shredded at the next start, and a workspace closed meanwhile is still
 *     ignored. (Before §74d this hop claimed a boot reconciliation that did
 *     not exist.) Closed.
 *  4. Double-handoff: no handoff; fs.watch fires into one handler. Closed.
 *  5. Wrong-conversation: shred only ever names a chatId we *saw in the
 *     index* a moment ago. Owner's current chat is still in the index,
 *     so it cannot match. Closed.
 *  6. Login overwrite: never touches auth.json or login state. Closed.
 *  7. UI lag: delete fires within ~500 ms of the UI click (debounce +
 *     fs.watch latency). Closed.
 *
 * ---------------------------------------------------------------------------
 * Non-goals
 *
 *  - Deleting chats older than N days (the CLI tool does that).
 *  - Nuking agent-tools orphans (no correlator; age sweep handles those).
 *  - Running when Cursor is closed. fs.watch would be alive but Cursor's
 *    chats dir is static when Cursor is closed, so there's nothing to
 *    react to.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { planForChat, executePlan } from "./transcript-shred.mjs";

const CURSOR_ROOT = path.join(os.homedir(), ".cursor");
const CHATS_ROOT = path.join(CURSOR_ROOT, "chats");

function dirsIn(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return []; }
}

function snapshotIndex(chatsRoot) {
  const out = new Map();
  for (const hash of dirsIn(chatsRoot)) {
    out.set(hash, new Set(dirsIn(path.join(chatsRoot, hash))));
  }
  return out;
}

// §74d: the snapshot survives restarts so start() can catch deletes made
// while no watcher ran. Only the live default tree gets a state file; a
// proof's sandbox passes its own (or none, and then nothing is saved).
const DEFAULT_STATE = path.join(import.meta.dirname, "transcript-watcher-state.json");

export function loadSnapshot(file) {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || typeof raw.index !== "object") return null;
    const out = new Map();
    for (const [hash, ids] of Object.entries(raw.index)) {
      if (Array.isArray(ids)) out.set(hash, new Set(ids.map(String)));
    }
    return out;
  } catch { return null; }
}

function saveSnapshot(file, snap) {
  if (!file) return;
  const index = {};
  for (const [hash, ids] of snap) index[hash] = [...ids];
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), index }));
    fs.renameSync(tmp, file);
  } catch { /* next rescan saves again */ }
}

// Core discriminator. Compares old snapshot to current state, returns the
// list of chatIds that were deleted FROM THE UI (chat gone but its
// workspace hash still present). Workspace-closed cases (whole hash
// vanished) are deliberately NOT returned.
//
// Exported for the proof — the test must be able to call this with two
// synthetic snapshots and see the exact decision.
export function diffForShredding(oldSnap, newSnap) {
  const toShred = [];
  for (const [hash, oldIds] of oldSnap) {
    if (!newSnap.has(hash)) continue;      // workspace closed — ignore
    const newIds = newSnap.get(hash);
    for (const id of oldIds) {
      if (!newIds.has(id)) toShred.push({ chatId: id, hash });
    }
  }
  return toShred;
}

// Shred one chat with the shared plan + execute from transcript-shred.mjs.
// Returns { bytesFreed, dirsRemoved, filesRemoved, errors }. Safe when
// the chat has no transcript on disk (plan is empty, result is zeros).
export function shredOne(chatId, { dryRun = false, projectsRoot, chatsRoot } = {}) {
  const ops = planForChat(chatId, projectsRoot, chatsRoot);
  if (!ops.length) return { bytesFreed: 0, dirsRemoved: 0, filesRemoved: 0, errors: 0, opCount: 0 };
  return executePlan(ops, { apply: !dryRun });
}

// Start the watcher. Exposed hooks (all optional, defaulted) so the proof
// can run against a sandbox tmpdir without touching the real tree.
//
//  - chatsRoot      : path to ~/.cursor/chats equivalent
//  - projectsRoot   : path to ~/.cursor/projects equivalent (for planForChat)
//  - debounceMs     : rescan delay after an event burst
//  - onShred(info)  : called with { chatId, hash, result } after each shred
//  - log(msg)       : log sink (default process.stderr.write + newline)
//
// Returns { stop(), rescan(), snapshot() } so the host can inject events
// and stop the watcher cleanly on slot shutdown.
export function startTranscriptWatcher({
  chatsRoot = CHATS_ROOT,
  projectsRoot,
  debounceMs = 500,
  onShred = () => {},
  log = (m) => process.stderr.write(`[transcript-watcher] ${m}\n`),
  stateFile = chatsRoot === CHATS_ROOT ? DEFAULT_STATE : null,
} = {}) {
  const saved = loadSnapshot(stateFile);
  let snap = saved || snapshotIndex(chatsRoot);
  let pending = null;
  let stopped = false;

  log(`watching ${chatsRoot} — ${saved ? "saved" : "initial"} snapshot: ${[...snap.entries()].map(([h, s]) => `${h.slice(0, 6)}=${s.size}`).join(", ") || "(empty)"}`);

  function rescan() {
    if (stopped) return [];
    const next = snapshotIndex(chatsRoot);
    const toShred = diffForShredding(snap, next);
    const results = [];
    for (const { chatId, hash } of toShred) {
      // Re-check: the chatId really is gone from the index on disk right
      // now. This closes a tiny race where Cursor briefly removes and
      // re-adds the subdir during a rename (shouldn't happen, but the
      // cost of the extra fs.existsSync is negligible).
      if (fs.existsSync(path.join(chatsRoot, hash, chatId))) continue;
      try {
        const result = shredOne(chatId, { projectsRoot, chatsRoot });
        log(`shred ${chatId} (hash ${hash.slice(0, 6)}): ${result.dirsRemoved} dirs, ${result.filesRemoved} files, ${Math.round(result.bytesFreed / 1024)} KB freed, ${result.errors} errors`);
        results.push({ chatId, hash, result });
        onShred({ chatId, hash, result });
      } catch (e) {
        log(`shred ${chatId} FAILED: ${e.message}`);
      }
    }
    snap = next;
    saveSnapshot(stateFile, snap);
    return results;
  }

  // §74d: boot reconciliation. With a saved snapshot this shreds the chats
  // deleted while no watcher ran; without one it just records the index.
  const bootShreds = rescan();
  if (saved) log(`boot reconciliation: ${bootShreds.length} chat(s) deleted while the watcher was down`);

  function schedule() {
    if (stopped) return;
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; rescan(); }, debounceMs);
  }

  let watcher = null;
  try {
    // recursive:true is supported on Windows (ReadDirectoryChangesW) and
    // macOS. On Linux fs.watch recursive isn't native — but Flash slots
    // run on Windows so we don't need the fallback here. If that ever
    // changes, we'd need chokidar or per-subdir watchers.
    fs.mkdirSync(chatsRoot, { recursive: true });
    watcher = fs.watch(chatsRoot, { recursive: true }, () => schedule());
    watcher.on("error", (e) => log(`fs.watch error: ${e.message}`));
  } catch (e) {
    log(`fs.watch init failed: ${e.message} (watcher inert)`);
  }

  return {
    rescan,
    snapshot: () => snap,
    stop() {
      stopped = true;
      if (pending) { clearTimeout(pending); pending = null; }
      if (watcher) { try { watcher.close(); } catch {} }
    },
  };
}

// Run standalone for manual verification (optional). The slot imports
// `startTranscriptWatcher` directly; no CLI flag needed.
import { pathToFileURL } from "node:url";
// §74: guard argv[1] (same import-time throw as transcript-shred.mjs).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const w = startTranscriptWatcher({});
  process.on("SIGINT", () => { w.stop(); process.exit(0); });
  process.on("SIGTERM", () => { w.stop(); process.exit(0); });
  // Keep the event loop alive
  setInterval(() => {}, 1 << 30);
}
