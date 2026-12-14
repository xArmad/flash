#!/usr/bin/env node
/**
 * Flash self-update for installed copies (not the owner's git checkout).
 *
 * The newest GitHub release of xArmad/flash carries `manifest.json`: the
 * version, the tag, and the sha256 of every shipped file (and of the engine
 * exe). Every check hashes the files on disk against it, so a file edited or
 * truncated by hand is repaired too. Files come from raw.githubusercontent at
 * the release tag (immutable bytes), each one verified before anything moves.
 *
 * Apply is all-or-nothing up to the renames: every file is downloaded and
 * verified into a staging folder first; a single bad hash changes nothing.
 * Replaced files are kept in `.update-backup/` (one generation) for --rollback.
 * Files the user's machine writes (logs, accounts, state) are never in the
 * manifest, so they are never touched; a file is deleted only when the
 * previous manifest shipped it and the new one does not.
 *
 * Reloads use the existing idle-gated tools and never cut a chat:
 *   supervisor files changed -> _reload_supervisor_now.mjs
 *   other bridge files      -> _reload_slot_now.mjs
 *   engine exe changed      -> _swap_engine_idle.mjs --approved
 *   extension files changed -> reported (`reloadWindow: true`); the extension asks
 * Reloads only run when Flash is on in THIS install (bridge/flash.on), so a
 * second copy on the machine (a proof, a test install) never restarts the live one.
 *
 *   node flash-update.mjs --check --json      what would change
 *   node flash-update.mjs --apply --json      update now
 *   node flash-update.mjs --rollback --json   put the previous files back
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = process.env.FLASH_UPDATE_REPO || "xArmad/flash";
export const MANIFEST_URL = process.env.FLASH_UPDATE_MANIFEST || `https://github.com/${REPO}/releases/latest/download/manifest.json`;
export const RAW_BASE = process.env.FLASH_UPDATE_RAW || `https://raw.githubusercontent.com/${REPO}`;
const STATE_NAME = "flash-release.json";
const LOCK_STALE_MS = 15 * 60_000;
const ENGINE_REL = "bridge/vendor/cursor-byok/cursor-byok-desktop.exe";

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function fileHash(file) {
  try { return sha256(fs.readFileSync(file)); } catch { return ""; }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function safeRel(rel) {
  const norm = path.posix.normalize(String(rel || "").replace(/\\/g, "/"));
  if (!norm || norm.startsWith("../") || norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.includes("/../")) {
    throw new Error(`unsafe path in manifest: ${rel}`);
  }
  if (!norm.startsWith("bridge/")) throw new Error(`manifest path outside bridge/: ${rel}`);
  return norm;
}

export function validManifest(m) {
  if (!m || typeof m !== "object" || m.v !== 1) return false;
  if (typeof m.version !== "string" || typeof m.tag !== "string" || !Array.isArray(m.files) || !m.files.length) return false;
  for (const f of m.files) {
    if (!f || typeof f.path !== "string" || !/^[0-9a-f]{64}$/.test(String(f.sha256))) return false;
    safeRel(f.path);
  }
  if (m.engine && (!/^[0-9a-f]{64}$/.test(String(m.engine.sha256)) || typeof m.engine.url !== "string")) return false;
  return true;
}

async function fetchBytes(fetchImpl, url, timeoutMs = 60_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { signal: ctrl.signal, redirect: "follow", headers: { "cache-control": "no-cache" } });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    return Buffer.from(await r.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/** What differs between the disk under `root` and `manifest`. Pure apart from reading files. */
export function planUpdate(root, manifest, previous = null) {
  const changed = [];
  for (const f of manifest.files) {
    const rel = safeRel(f.path);
    if (fileHash(path.join(root, rel)) !== f.sha256) changed.push(rel);
  }
  const shipped = new Set(manifest.files.map((f) => safeRel(f.path)));
  const removed = [];
  for (const f of previous?.files || []) {
    let rel;
    try { rel = safeRel(f.path); } catch { continue; }
    if (!shipped.has(rel) && fs.existsSync(path.join(root, rel))) removed.push(rel);
  }
  const engine = manifest.engine && fileHash(path.join(root, ENGINE_REL)) !== manifest.engine.sha256;
  return { changed, removed, engine: Boolean(engine) };
}

/** Which reloads a set of changed repo paths needs. */
export function reloadsFor(root, paths, engine) {
  const supervisorList = readJson(path.join(root, "bridge", "supervisor-code.json"), { files: [] }).files || [];
  const supervisor = new Set(supervisorList.map((f) => `bridge/${f}`));
  const out = { supervisor: false, host: false, window: false, engine: Boolean(engine) };
  for (const p of paths) {
    if (p.startsWith("bridge/flash-switch/")) out.window = true;
    else if (supervisor.has(p)) out.supervisor = true;
    else out.host = true;
  }
  return out;
}

function acquireLock(file, now = Date.now()) {
  try {
    const fd = fs.openSync(file, "wx");
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
    fs.closeSync(fd);
    return true;
  } catch {
    const held = readJson(file, null);
    let alive = false;
    try { if (held?.pid) { process.kill(held.pid, 0); alive = true; } } catch { alive = false; }
    if (alive && now - Number(held?.at || 0) < LOCK_STALE_MS) return false;
    try { fs.unlinkSync(file); } catch { return false; }
    return acquireLock(file, now);
  }
}

function replaceFile(target, bytes) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.flash-new`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, target);
}

function defaultSpawn(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, ...env } });
  child.unref();
}

/**
 * One check-or-apply. Every side effect that leaves the folder is injected:
 * fetchImpl (network) and spawnImpl (reload scripts).
 */
export async function runUpdate({
  root = path.resolve(HERE, ".."),
  apply = false,
  reload = true,
  fetchImpl = globalThis.fetch,
  spawnImpl = defaultSpawn,
  manifestUrl = MANIFEST_URL,
  rawBase = RAW_BASE,
} = {}) {
  const bridge = path.join(root, "bridge");
  if (fs.existsSync(path.join(root, ".git")) && !process.env.FLASH_UPDATE_ALLOW_GIT) {
    return { ok: true, skipped: "git checkout: this copy is updated by git, not by releases" };
  }
  const statePath = path.join(bridge, STATE_NAME);
  const previous = readJson(statePath, null);
  const manifest = JSON.parse((await fetchBytes(fetchImpl, manifestUrl, 20_000)).toString("utf8"));
  if (!validManifest(manifest)) throw new Error("the release manifest is not valid");
  const plan = planUpdate(root, manifest, previous);
  const upToDate = !plan.changed.length && !plan.removed.length && !plan.engine;
  const base = { ok: true, current: previous?.version || null, latest: manifest.version, ...plan, upToDate };
  if (!apply || upToDate) {
    if (apply && previous?.version !== manifest.version) fs.writeFileSync(statePath, JSON.stringify(manifest, null, 2));
    return base;
  }

  const lockPath = path.join(bridge, ".update.lock");
  if (!acquireLock(lockPath)) return { ...base, ok: false, busy: true, error: "another update is running" };
  try {
    const byPath = new Map(manifest.files.map((f) => [safeRel(f.path), f]));
    const staged = new Map();
    for (const rel of plan.changed) {
      const want = byPath.get(rel);
      const bytes = await fetchBytes(fetchImpl, `${rawBase}/${encodeURIComponent(manifest.tag)}/${rel.split("/").map(encodeURIComponent).join("/")}`);
      if (sha256(bytes) !== want.sha256) throw new Error(`hash mismatch for ${rel}; nothing was changed`);
      staged.set(rel, bytes);
    }
    let engineBytes = null;
    if (plan.engine) {
      engineBytes = await fetchBytes(fetchImpl, manifest.engine.url, 15 * 60_000);
      if (sha256(engineBytes) !== manifest.engine.sha256) throw new Error("hash mismatch for the engine; nothing was changed");
    }

    const backup = path.join(bridge, ".update-backup");
    fs.rmSync(backup, { recursive: true, force: true });
    fs.mkdirSync(backup, { recursive: true });
    const backedUp = [];
    for (const rel of [...staged.keys(), ...plan.removed]) {
      const src = path.join(root, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(backup, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      backedUp.push(rel);
    }
    fs.writeFileSync(path.join(backup, "backup.json"), JSON.stringify({ from: previous?.version || null, to: manifest.version, files: backedUp, added: [...staged.keys()].filter((r) => !backedUp.includes(r)) }, null, 2));

    for (const [rel, bytes] of staged) replaceFile(path.join(root, rel), bytes);
    for (const rel of plan.removed) fs.rmSync(path.join(root, rel), { force: true });
    let engineFile = "";
    if (engineBytes) {
      engineFile = path.join(root, "bridge", "vendor", "cursor-byok", "cursor-byok-desktop.download.exe");
      replaceFile(engineFile, engineBytes);
    }
    fs.writeFileSync(statePath, JSON.stringify(manifest, null, 2));

    const reloads = reloadsFor(root, [...staged.keys(), ...plan.removed], plan.engine);
    const flashOn = fs.existsSync(path.join(bridge, "flash.on"));
    const started = [];
    if (reload && flashOn) {
      if (reloads.supervisor) { spawnImpl(path.join(bridge, "_reload_supervisor_now.mjs"), [], {}); started.push("supervisor"); }
      else if (reloads.host) { spawnImpl(path.join(bridge, "_reload_slot_now.mjs"), [], {}); started.push("host"); }
    }
    if (engineFile) {
      // Replace in place only when nothing runs the old exe. Windows refuses to
      // overwrite a running program (EPERM), and the engine runs on its own,
      // so closing Cursor does not stop it: the owner's re-install failed with
      // "EPERM ... rename cursor-byok-desktop.exe.flash-new" (2026-12-14). A
      // locked exe goes to the idle-gated swap, which stops the engine between
      // turns, replaces the file and starts the new one.
      let swapLater = reload && flashOn;
      if (!swapLater) {
        try {
          replaceFile(path.join(root, ENGINE_REL), engineBytes);
          fs.rmSync(engineFile, { force: true });
        } catch (error) {
          if (!["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
          try { fs.rmSync(`${path.join(root, ENGINE_REL)}.flash-new`, { force: true }); } catch { /* not there */ }
          swapLater = true;
        }
      }
      if (swapLater) {
        spawnImpl(path.join(bridge, "_swap_engine_idle.mjs"), ["--approved"], { FLASH_ENGINE_SRC: engineFile });
        started.push("engine");
      }
    }
    return { ...base, applied: true, current: manifest.version, reloads, started, reloadWindow: reloads.window };
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

export function rollback(root = path.resolve(HERE, "..")) {
  const bridge = path.join(root, "bridge");
  const backup = path.join(bridge, ".update-backup");
  const info = readJson(path.join(backup, "backup.json"), null);
  if (!info) return { ok: false, error: "no previous version is saved" };
  for (const rel of info.files) replaceFile(path.join(root, safeRel(rel)), fs.readFileSync(path.join(backup, rel)));
  for (const rel of info.added || []) fs.rmSync(path.join(root, safeRel(rel)), { force: true });
  fs.rmSync(path.join(bridge, STATE_NAME), { force: true });
  fs.rmSync(backup, { recursive: true, force: true });
  return { ok: true, restored: info.from, files: info.files.length };
}

async function main(argv) {
  const json = argv.includes("--json");
  const rootArg = argv.indexOf("--root");
  const root = rootArg >= 0 ? path.resolve(argv[rootArg + 1]) : path.resolve(HERE, "..");
  let result;
  try {
    if (argv.includes("--rollback")) result = rollback(root);
    else result = await runUpdate({ root, apply: argv.includes("--apply"), reload: !argv.includes("--no-reload") });
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
  else if (result.skipped) console.log(result.skipped);
  else if (!result.ok) console.log(`update failed: ${result.error}`);
  else if (result.upToDate) console.log(`Flash ${result.latest} is up to date`);
  else if (result.applied) console.log(`Flash updated to ${result.current}: ${result.changed.length} file(s)${result.engine ? " + engine" : ""}${result.started?.length ? `; reloading ${result.started.join(", ")} when idle` : ""}`);
  else if (result.restored !== undefined) console.log(`rolled back to ${result.restored || "the previous files"} (${result.files} file(s))`);
  else console.log(`update available: ${result.current || "unknown"} -> ${result.latest} (${result.changed.length} file(s)${result.engine ? " + engine" : ""})`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv.slice(2));
}
