#!/usr/bin/env node
/**
 * bridge/transcript-shred.mjs — §70a 2026-11-07
 *
 * Owner, 2026-11-07 12:14 local (UTC-6):
 *   > We need to side track for a second. Massive issue, I reverted and did a
 *   > prompt override and yet whatever was there was still recoverable and it
 *   > was able to see what was there
 *
 * The leak surface (measured on this machine, 2026-11-07):
 *   - 709 orphan chat transcripts across all projects = 379.3 MB of JSONL
 *   - `C:\Users\armad\.cursor\projects\<proj>\agent-transcripts\<chatId>\
 *     <chatId>.jsonl` is written on every assistant turn and NEVER removed
 *     by Cursor's UI "delete chat" / rewind / revert path.
 *   - Terminal output at `.../projects/<proj>/terminals/<shellId>.txt`
 *     is referenced inside the JSONL and persists identically.
 *   - Tool-output sidecars at `.../projects/<proj>/agent-tools/<uuid>.txt`
 *     live in a separate pool (not referenced from the JSONL) and leak
 *     the same way.
 *   - `.cursor/chats/<workspaceHash>/<chatId>/store.db` is the ONLY index
 *     Cursor's UI uses, but it is session-scoped — closing the workspace
 *     clears that hash's folder, so "not in index" DOES NOT mean "owner
 *     deleted". Using it as a bulk-delete oracle would nuke live chats
 *     of every project the owner hasn't opened recently.
 *
 * Design:
 *   - Default is DRY-RUN. `--apply` is required to delete.
 *   - Targeted shred (`--chat <id>`) is safe to apply directly — the
 *     owner is naming one chat they want gone.
 *   - Bulk shred (`--orphans`, `--older-than`) prints a report in
 *     dry-run mode and refuses to apply without an age gate (`--older-than Nd`)
 *     OR an explicit `--yes-nuke-all` token.
 *
 * Hop map (user_rule, 2026-10-25):
 *   1. Cursor resends: idempotent (second run finds nothing). Closed.
 *   2. Concurrent cook: filesystem operations are atomic per path. Closed.
 *   3. Worker dies mid-shred: partial delete is safe (jsonl gone first,
 *      then subagents, then terminal files, then chat index). Any leftover
 *      is caught by the next sweep. Closed.
 *   4. Double-handoff: this is a CLI, no handoff. Closed.
 *   5. Wrong-conversation write: we never write, we only delete named paths. Closed.
 *   6. Login overwrite: we never touch auth.json or login state. Closed.
 *   7. UI lag: n/a (CLI). Closed.
 *
 * Non-goals:
 *   - Secure-delete / multi-pass overwrite. On SSD this is a myth; a
 *     single `fs.rm` is sufficient against a casual-reader threat model
 *     (another Cursor chat on the same user account enumerating the
 *     files). If the owner wants nuclear forensic wipe, that's a
 *     separate ask ("sdelete" from Sysinternals).
 *   - Patching Cursor's write path. That's much deeper surgery and
 *     doesn't address the 709 chats ALREADY on disk.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

const CURSOR_ROOT = path.join(os.homedir(), ".cursor");
const PROJECTS_ROOT = path.join(CURSOR_ROOT, "projects");
const CHATS_ROOT = path.join(CURSOR_ROOT, "chats");

// ---------------------------------------------------------------------------
// FS helpers — all crash-safe (missing files = silent no-op, callers get count)

function dirsIn(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return []; }
}

function filesIn(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true })
      .filter((d) => d.isFile()).map((d) => d.name);
  } catch { return []; }
}

function walkBytes(root) {
  let bytes = 0, files = 0;
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else { try { bytes += fs.statSync(full).size; files += 1; } catch {} }
    }
  }
  return { bytes, files };
}

function rmDir(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); return true; }
  catch (e) { return { err: e.message }; }
}
function rmFile(p) {
  try { fs.rmSync(p, { force: true }); return true; }
  catch (e) { return { err: e.message }; }
}

// ---------------------------------------------------------------------------
// Chat correlation — given a chatId, find every path on disk that carries
// its content. Returns a plan (list of ops) that --apply then executes.

// Live chat index (ephemeral: only populated for workspaces currently open).
export function liveChatIdSet(chatsRoot = CHATS_ROOT) {
  const set = new Set();
  for (const hash of dirsIn(chatsRoot)) {
    for (const chatId of dirsIn(path.join(chatsRoot, hash))) set.add(chatId);
  }
  return set;
}

// Scan a JSONL for every referenced shell id. Cursor emits terminal paths
// as "...\\terminals\\<id>.txt" in both message text and tool outputs.
// Returns a Set<string> of id strings.
export function shellIdsInJsonl(jsonlPath) {
  const out = new Set();
  let txt;
  try { txt = fs.readFileSync(jsonlPath, "utf8"); } catch { return out; }
  for (const m of txt.matchAll(/terminals[\\/\\\\]+(\d+)\.txt/g)) out.add(m[1]);
  return out;
}

// Same scan but returns full ABSOLUTE paths when present. A chat started
// while workspace A was open can still reference terminals under workspace
// B (e.g. a background shell), so we must match the real on-disk path,
// not just assume same-project. Returns an array of filesystem-resolved
// candidates (may include duplicates — caller dedupes).
export function shellFilePathsInJsonl(jsonlPath) {
  const out = [];
  let txt;
  try { txt = fs.readFileSync(jsonlPath, "utf8"); } catch { return out; }
  // Absolute windows paths inside JSONL look like
  // "C:\\\\Users\\\\armad\\\\.cursor\\\\projects\\\\<p>\\\\terminals\\\\<id>.txt"
  // The parse to JSON would give us
  // "C:\\Users\\armad\\.cursor\\projects\\<p>\\terminals\\<id>.txt"
  // but we regex over the raw (JSON-escaped) bytes so we match both
  // levels of escaping.
  const re = /([A-Za-z]:(?:\\\\|\\|\/)[^"']*?terminals(?:\\\\|\\|\/)\d+\.txt)/g;
  for (const m of txt.matchAll(re)) {
    const normalized = m[1].replace(/\\\\/g, "\\").replace(/\//g, "\\");
    out.push(normalized);
  }
  return out;
}

// For a given chat, enumerate every path that holds its data.
export function planForChat(chatId, projectsRoot = PROJECTS_ROOT, chatsRoot = CHATS_ROOT) {
  const ops = [];
  // Agent-transcripts/<chatId> folder(s) across every project (chatIds
  // are UUIDs so collisions are negligible, but we scan all to be safe).
  for (const proj of dirsIn(projectsRoot)) {
    const chatDir = path.join(projectsRoot, proj, "agent-transcripts", chatId);
    if (fs.existsSync(chatDir)) {
      // 1. Read the jsonl FIRST so we can correlate terminal files BEFORE
      //    we delete it.
      const jsonl = path.join(chatDir, `${chatId}.jsonl`);
      const shellIds = fs.existsSync(jsonl) ? shellIdsInJsonl(jsonl) : new Set();
      const absPaths = fs.existsSync(jsonl) ? new Set(shellFilePathsInJsonl(jsonl)) : new Set();
      // 2a. Absolute terminal paths extracted from the jsonl (may point to
      //     other projects' terminal dirs for cross-workspace shells).
      for (const abs of absPaths) {
        if (fs.existsSync(abs)) {
          const sz = (() => { try { return fs.statSync(abs).size; } catch { return 0; } })();
          ops.push({ kind: "rmFile", path: abs, reason: `terminal (abs path) referenced by chat ${chatId}`, bytes: sz });
        }
      }
      // 2b. Fallback: look in the chat's own project terminal dir by id.
      const termDir = path.join(projectsRoot, proj, "terminals");
      for (const sid of shellIds) {
        const termFile = path.join(termDir, `${sid}.txt`);
        if (fs.existsSync(termFile) && !absPaths.has(termFile)) {
          const sz = (() => { try { return fs.statSync(termFile).size; } catch { return 0; } })();
          ops.push({ kind: "rmFile", path: termFile, reason: `terminal ${sid} referenced by chat ${chatId}`, bytes: sz });
        }
      }
      // 3. The chat folder itself (jsonl + subagents/)
      const w = walkBytes(chatDir);
      ops.push({ kind: "rmDir", path: chatDir, reason: `chat ${chatId} transcript`, bytes: w.bytes, files: w.files });
    }
  }
  // .cursor/chats/<hash>/<chatId>/ live-index entry (if currently loaded)
  for (const hash of dirsIn(chatsRoot)) {
    const idx = path.join(chatsRoot, hash, chatId);
    if (fs.existsSync(idx)) {
      const w = walkBytes(idx);
      ops.push({ kind: "rmDir", path: idx, reason: `chat ${chatId} live-index`, bytes: w.bytes, files: w.files });
    }
  }
  return ops;
}

// All chatIds that exist on disk (across every project).
export function allTranscriptChatIds(projectsRoot = PROJECTS_ROOT) {
  const out = [];
  for (const proj of dirsIn(projectsRoot)) {
    const tx = path.join(projectsRoot, proj, "agent-transcripts");
    for (const id of dirsIn(tx)) out.push({ project: proj, chatId: id, path: path.join(tx, id) });
  }
  return out;
}

// Chats whose last-write-time is older than ageMs. Correlates all paths.
export function planForAge(ageMs, projectsRoot = PROJECTS_ROOT, chatsRoot = CHATS_ROOT) {
  const cutoff = Date.now() - ageMs;
  const ops = [];
  for (const { project, chatId, path: chatDir } of allTranscriptChatIds(projectsRoot)) {
    let mtime = 0;
    try { mtime = fs.statSync(chatDir).mtimeMs; } catch { continue; }
    if (mtime > cutoff) continue;
    // Correlated shell files
    const jsonl = path.join(chatDir, `${chatId}.jsonl`);
    const shellIds = fs.existsSync(jsonl) ? shellIdsInJsonl(jsonl) : new Set();
    const termDir = path.join(projectsRoot, project, "terminals");
    for (const sid of shellIds) {
      const termFile = path.join(termDir, `${sid}.txt`);
      if (fs.existsSync(termFile)) ops.push({ kind: "rmFile", path: termFile, reason: `terminal ${sid} of chat ${chatId}` });
    }
    const w = walkBytes(chatDir);
    ops.push({ kind: "rmDir", path: chatDir, reason: `chat ${chatId} transcript (older than age)`, bytes: w.bytes, files: w.files });
    for (const hash of dirsIn(chatsRoot)) {
      const idx = path.join(chatsRoot, hash, chatId);
      if (fs.existsSync(idx)) ops.push({ kind: "rmDir", path: idx, reason: `chat ${chatId} live-index`, bytes: walkBytes(idx).bytes, files: walkBytes(idx).files });
    }
  }
  // Agent-tools files older than age (no correlator available — go by mtime)
  for (const proj of dirsIn(projectsRoot)) {
    const atDir = path.join(projectsRoot, proj, "agent-tools");
    for (const f of filesIn(atDir)) {
      const full = path.join(atDir, f);
      try {
        const s = fs.statSync(full);
        if (s.mtimeMs < cutoff) ops.push({ kind: "rmFile", path: full, reason: `agent-tools orphan older than age`, bytes: s.size });
      } catch {}
    }
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Execution

export function executePlan(ops, { apply = false } = {}) {
  // Dry-run: counts are ZERO for *Removed (nothing was removed). bytesFreed
  // is the projected size only when apply:true, else 0, so callers can tell
  // the two modes apart. First iteration silently counted op.files toward
  // removed-in-dry-run which was wrong — the proof T2 caught it.
  let bytesFreed = 0, filesRemoved = 0, dirsRemoved = 0, errors = 0;
  for (const op of ops) {
    if (!apply) continue;
    if (op.kind === "rmDir") {
      const r = rmDir(op.path);
      if (r === true) { dirsRemoved += 1; bytesFreed += op.bytes || 0; filesRemoved += op.files || 0; }
      else errors += 1;
    } else if (op.kind === "rmFile") {
      const r = rmFile(op.path);
      if (r === true) { filesRemoved += 1; bytesFreed += op.bytes || 0; }
      else errors += 1;
    }
  }
  return { bytesFreed, filesRemoved, dirsRemoved, errors, opCount: ops.length };
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const out = { cmd: null, chatId: null, project: null, olderDays: null, apply: false, confirm: null, json: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--chat") out.chatId = argv[++i];
    else if (a === "--project") out.project = argv[++i];
    else if (a === "--older-than") { const v = argv[++i]; const m = /^(\d+)d$/.exec(v); if (!m) throw new Error("--older-than wants Nd like 30d"); out.olderDays = Number(m[1]); }
    else if (a === "--apply") out.apply = true;
    else if (a === "--force") out.force = true;
    else if (a === "--yes-nuke-all") out.confirm = "yes-nuke-all";
    else if (a === "--json") out.json = true;
    else if (!out.cmd && !a.startsWith("--")) out.cmd = a;
  }
  return out;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function printPlan(ops, apply) {
  const bytes = ops.reduce((a, o) => a + (o.bytes || 0), 0);
  const fileOps = ops.filter((o) => o.kind === "rmFile").length;
  const dirOps = ops.filter((o) => o.kind === "rmDir").length;
  console.log(`${apply ? "APPLYING" : "DRY RUN"} — ${ops.length} ops (${dirOps} dirs, ${fileOps} files), ${fmtBytes(bytes)} would be freed`);
  for (const op of ops.slice(0, 20)) {
    console.log(`  ${op.kind === "rmDir" ? "rmdir" : "rm   "} ${op.path}   (${op.reason}${op.bytes != null ? `, ${fmtBytes(op.bytes)}` : ""})`);
  }
  if (ops.length > 20) console.log(`  ... ${ops.length - 20} more`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.cmd) {
    console.log(`usage:
  node bridge/transcript-shred.mjs list [--project <name>]
  node bridge/transcript-shred.mjs shred-chat --chat <chatId> [--apply]
  node bridge/transcript-shred.mjs shred-older-than --older-than 30d [--apply]
  node bridge/transcript-shred.mjs orphan-report
  node bridge/transcript-shred.mjs nuke-all [--apply --yes-nuke-all]

Defaults to DRY-RUN. --apply is required for any deletion.`);
    process.exit(0);
  }

  if (args.cmd === "list") {
    const all = allTranscriptChatIds();
    const live = liveChatIdSet();
    const byProj = new Map();
    for (const row of all) {
      if (args.project && row.project !== args.project) continue;
      if (!byProj.has(row.project)) byProj.set(row.project, []);
      let mtime = 0, bytes = 0;
      try { const s = fs.statSync(row.path); mtime = s.mtimeMs; bytes = walkBytes(row.path).bytes; } catch {}
      byProj.get(row.project).push({ chatId: row.chatId, live: live.has(row.chatId), mtime, bytes });
    }
    for (const [proj, rows] of byProj) {
      console.log(`\n${proj}  (${rows.length} chats)`);
      rows.sort((a, b) => b.mtime - a.mtime);
      for (const r of rows.slice(0, 30)) {
        const d = new Date(r.mtime).toISOString().slice(0, 10);
        console.log(`  ${r.live ? "●LIVE" : "○orph"}  ${d}  ${fmtBytes(r.bytes).padStart(10)}  ${r.chatId}`);
      }
      if (rows.length > 30) console.log(`  ... ${rows.length - 30} more`);
    }
    return;
  }

  if (args.cmd === "shred-chat") {
    if (!args.chatId) { console.error("--chat <chatId> required"); process.exit(2); }
    const live = liveChatIdSet();
    if (live.has(args.chatId) && !args.force) {
      console.error(`REFUSING: chat ${args.chatId} is CURRENTLY LIVE in Cursor's index.`);
      console.error(`This could be your active chat. Pass --force if you really mean it.`);
      process.exit(3);
    }
    const ops = planForChat(args.chatId);
    if (!ops.length) { console.log(`no traces of chat ${args.chatId} on disk`); return; }
    printPlan(ops, args.apply);
    const r = executePlan(ops, { apply: args.apply });
    if (args.apply) console.log(`\ndone: ${r.dirsRemoved} dirs, ${r.filesRemoved} files, ${fmtBytes(r.bytesFreed)} freed, ${r.errors} errors`);
    return;
  }

  if (args.cmd === "shred-older-than") {
    if (!args.olderDays) { console.error("--older-than Nd required"); process.exit(2); }
    const ops = planForAge(args.olderDays * 86400 * 1000);
    if (!ops.length) { console.log(`nothing older than ${args.olderDays}d`); return; }
    printPlan(ops, args.apply);
    const r = executePlan(ops, { apply: args.apply });
    if (args.apply) console.log(`\ndone: ${r.dirsRemoved} dirs, ${r.filesRemoved} files, ${fmtBytes(r.bytesFreed)} freed, ${r.errors} errors`);
    return;
  }

  if (args.cmd === "orphan-report") {
    const all = allTranscriptChatIds();
    const live = liveChatIdSet();
    const orphans = all.filter((r) => !live.has(r.chatId));
    const byProj = new Map();
    let total = 0;
    for (const row of orphans) {
      const b = walkBytes(row.path).bytes;
      total += b;
      if (!byProj.has(row.project)) byProj.set(row.project, { count: 0, bytes: 0 });
      const p = byProj.get(row.project);
      p.count += 1; p.bytes += b;
    }
    console.log("ORPHAN REPORT (chat not in Cursor's currently-loaded index)");
    console.log("WARNING: Cursor's .cursor/chats/<hash> is session-scoped.");
    console.log("         A chat shows as 'orphan' here if its workspace is NOT currently open.");
    console.log("         Use --older-than Nd to filter by age before applying a bulk shred.\n");
    const rows = [...byProj.entries()].sort((a, b) => b[1].bytes - a[1].bytes);
    for (const [proj, p] of rows) {
      console.log(`  ${proj.padEnd(60)} ${String(p.count).padStart(4)} chats  ${fmtBytes(p.bytes).padStart(10)}`);
    }
    console.log(`\nTOTAL: ${orphans.length} orphan chats, ${fmtBytes(total)}`);
    return;
  }

  if (args.cmd === "nuke-all") {
    if (!(args.apply && args.confirm === "yes-nuke-all")) {
      console.error("nuke-all REQUIRES both --apply and --yes-nuke-all tokens. Refusing.");
      process.exit(2);
    }
    // Nuclear: every agent-transcripts/*, agent-tools/*, terminals/* across every project
    let totalBytes = 0, totalFiles = 0, totalDirs = 0;
    for (const proj of dirsIn(PROJECTS_ROOT)) {
      for (const sub of ["agent-transcripts", "agent-tools", "terminals"]) {
        const dir = path.join(PROJECTS_ROOT, proj, sub);
        if (!fs.existsSync(dir)) continue;
        const w = walkBytes(dir);
        totalBytes += w.bytes; totalFiles += w.files;
        if (rmDir(dir) === true) totalDirs += 1;
        // recreate empty dir so Cursor's next write doesn't choke
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      }
    }
    console.log(`NUKED: ${totalDirs} top-level dirs, ${totalFiles} files, ${fmtBytes(totalBytes)} freed`);
    return;
  }

  console.error(`unknown command: ${args.cmd}`);
  process.exit(2);
}

// §74: guard argv[1]; pathToFileURL(undefined) threw at IMPORT time in any
// process started without a script path (eval, the reload import probe).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
