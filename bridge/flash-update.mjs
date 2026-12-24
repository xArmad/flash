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
 * Apply is all-or-nothing: every file is downloaded and verified first, and a
 * replacement that fails halfway puts back the files it had already replaced.
 * What an update replaced, the engine included, is kept in `.update-backup/`
 * (one version back) for --rollback. A version that was rolled back is not
 * installed again; the next newer one is.
 * Files the user's machine writes (logs, accounts, state) are never in the
 * manifest, so they are never touched; a file is deleted only when the
 * previous manifest shipped it and the new one does not.
 *
 * Reloads use the existing idle-gated tools and never cut a chat:
 *   supervisor files changed -> _reload_supervisor_now.mjs
 *   other bridge files      -> _reload_slot_now.mjs
 *   engine exe changed      -> _swap_engine_idle.mjs --approved
 *   extension files changed -> reported (`reloadWindow: true`); the extension asks
 * A reload that gave up, or was lost, is started again by the next check: that
 * check compares the code the running processes started from with the disk.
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
import { pidAlive } from "./pid-alive.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = process.env.FLASH_UPDATE_REPO || "xArmad/flash";
export const MANIFEST_URL = process.env.FLASH_UPDATE_MANIFEST || `https://github.com/${REPO}/releases/latest/download/manifest.json`;
export const RAW_BASE = process.env.FLASH_UPDATE_RAW || `https://raw.githubusercontent.com/${REPO}`;
const STATE_NAME = "flash-release.json";
const LOCK_STALE_MS = 15 * 60_000;
const ENGINE_REL = "bridge/vendor/cursor-byok/cursor-byok-desktop.exe";
const ENGINE_DOWNLOAD_REL = "bridge/vendor/cursor-byok/cursor-byok-desktop.download.exe";
/** What Windows answers while another program holds the file. */
const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);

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
    if (pidAlive(held?.pid) && now - Number(held?.at || 0) < LOCK_STALE_MS) return false;
    try { fs.unlinkSync(file); } catch { return false; }
    return acquireLock(file, now);
  }
}

/** A virus scanner or a reader holds a file for a moment; a running program holds it for good. */
function renameFile(from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt === 5 || !LOCKED.has(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * attempt);
    }
  }
}

function replaceFile(target, bytes) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.flash-new`;
  try {
    fs.writeFileSync(tmp, bytes);
    renameFile(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function defaultSpawn(script, args, env) {
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, ...env } });
  child.unref();
}


/**
 * Which running parts of THIS install were started from other code than the
 * disk now holds. The answer comes from the processes, not from a saved flag,
 * so it stays right when a reload gives up or its waiting process is killed.
 */
async function codeBehindDisk(root) {
  const bridge = path.join(root, "bridge");
  const behind = { supervisor: false, host: false };
  try {
    const { REV_FILE, supervisorCodeHash } = await import("./supervisor-rev.mjs");
    const running = readJson(path.join(bridge, REV_FILE), null);
    behind.supervisor = pidAlive(running?.pid) && running.codeHash !== supervisorCodeHash(bridge);
  } catch { /* unknown is not behind */ }
  try {
    const { liveRevision } = await import("./hot-reload-modules.mjs");
    if (pidAlive(Number(fs.readFileSync(path.join(bridge, "provider-host.pid"), "utf8").trim()))) {
      const answer = await fetch(`http://127.0.0.1:${Number(process.env.FLASH_SLOT_PORT) || 8766}/health`, { signal: AbortSignal.timeout(3000) });
      const { revision } = await answer.json();
      behind.host = Boolean(revision) && revision !== liveRevision(bridge);
    }
  } catch { /* a host that does not answer belongs to the supervisor */ }
  return behind;
}

/** The two scripts wait for idle and share the engine mutex, so starting both is safe. */
function startReloads(bridge, { supervisor, host }, spawnImpl) {
  const started = [];
  if (supervisor) { spawnImpl(path.join(bridge, "_reload_supervisor_now.mjs"), [], {}); started.push("supervisor"); }
  if (host) { spawnImpl(path.join(bridge, "_reload_slot_now.mjs"), [], {}); started.push("host"); }
  return started;
}

/**
 * Put the downloaded engine in place, or hand it to the idle-gated swap.
 * Windows refuses to overwrite a running program, and the engine keeps running
 * after Cursor closes: the owner's re-install failed with "EPERM ... rename
 * cursor-byok-desktop.exe" (2026-12-14). Returns true when it was handed over.
 */
function placeEngine(root, { swap, spawnImpl }) {
  const staged = path.join(root, ENGINE_DOWNLOAD_REL);
  if (!swap) {
    try {
      renameFile(staged, path.join(root, ENGINE_REL));
      return false;
    } catch (error) {
      if (!LOCKED.has(error?.code)) throw error;
    }
  }
  spawnImpl(path.join(root, "bridge", "_swap_engine_idle.mjs"), ["--approved"], { FLASH_ENGINE_SRC: staged });
  return true;
}

/** Replace and remove files; when one fails, put back what was already changed. */
function changeFiles(root, saved, staged, removed) {
  const done = [];
  try {
    for (const [rel, bytes] of staged) { replaceFile(path.join(root, rel), bytes); done.push(rel); }
    for (const rel of removed) { fs.rmSync(path.join(root, rel), { force: true }); done.push(rel); }
  } catch (error) {
    const lost = [];
    for (const rel of done) {
      const copy = path.join(saved, rel);
      try {
        if (fs.existsSync(copy)) replaceFile(path.join(root, rel), fs.readFileSync(copy));
        else fs.rmSync(path.join(root, rel), { force: true });
      } catch { lost.push(rel); }
    }
    if (lost.length) error.message += ` (and these files could not be put back: ${lost.join(", ")}; copies are in ${saved})`;
    else fs.rmSync(saved, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Write the current /goal, /judge and /self-review texts, with the installers now on disk.
 * Only install.ps1 did this, so an updated copy kept the texts it was born with.
 */
async function refreshCommands(root) {
  for (const [file, name] of [["_install_goal_command.mjs", "installGoalCommand"], ["_install_judge_command.mjs", "installJudgeCommand"], ["_install_self_review_command.mjs", "installSelfReviewCommand"]]) {
    try { (await import(pathToFileURL(path.join(root, "bridge", file)).href))[name]({ root }); } catch { /* the update itself is fine */ }
  }
}

/**
 * One check-or-apply. Every side effect that leaves the folder is injected:
 * fetchImpl (network), spawnImpl (reload scripts) and staleReloads (what runs).
 */
export async function runUpdate({
  root = path.resolve(HERE, ".."),
  apply = false,
  reload = true,
  fetchImpl = globalThis.fetch,
  spawnImpl = defaultSpawn,
  staleReloads = codeBehindDisk,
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
  const live = reload && fs.existsSync(path.join(bridge, "flash.on"));
  const reloadStale = async () => (apply && live ? startReloads(bridge, await staleReloads(root), spawnImpl) : []);
  if (previous?.rolledBackFrom === manifest.tag) {
    return {
      ok: true,
      skipped: `version ${manifest.version} was rolled back on this computer, so Flash waits for a newer one`,
      current: previous.version || null,
      latest: manifest.version,
      started: await reloadStale(),
    };
  }
  const plan = planUpdate(root, manifest, previous);
  const upToDate = !plan.changed.length && !plan.removed.length && !plan.engine;
  const base = { ok: true, current: previous?.version || null, latest: manifest.version, ...plan, upToDate };
  if (!apply || upToDate) {
    if (apply) await refreshCommands(root);
    if (apply && previous?.version !== manifest.version) fs.writeFileSync(statePath, JSON.stringify(manifest, null, 2));
    return { ...base, started: await reloadStale() };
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
    // On disk before any file is replaced, so a full disk changes nothing. A
    // swap can wait hours for idle; the next check reuses this download.
    if (plan.engine && fileHash(path.join(root, ENGINE_DOWNLOAD_REL)) !== manifest.engine.sha256) {
      const bytes = await fetchBytes(fetchImpl, manifest.engine.url, 15 * 60_000);
      if (sha256(bytes) !== manifest.engine.sha256) throw new Error("hash mismatch for the engine; nothing was changed");
      replaceFile(path.join(root, ENGINE_DOWNLOAD_REL), bytes);
    }

    const backup = path.join(bridge, ".update-backup");
    const next = `${backup}.next`;
    fs.rmSync(next, { recursive: true, force: true });
    fs.mkdirSync(next, { recursive: true });
    const save = (rel) => {
      const src = path.join(root, rel);
      if (!fs.existsSync(src)) return false;
      fs.mkdirSync(path.dirname(path.join(next, rel)), { recursive: true });
      fs.copyFileSync(src, path.join(next, rel));
      return true;
    };
    const files = [...staged.keys(), ...plan.removed].filter(save);
    fs.writeFileSync(path.join(next, "backup.json"), JSON.stringify({
      from: previous?.version || null,
      to: manifest.version,
      toTag: manifest.tag,
      files,
      added: [...staged.keys()].filter((rel) => !files.includes(rel)),
      engine: plan.engine && save(ENGINE_REL),
      manifest: previous,
    }, null, 2));

    changeFiles(root, next, staged, plan.removed);
    // Finishing or repairing the version already installed must not replace the
    // way back to the version before it.
    if (previous?.tag === manifest.tag && fs.existsSync(path.join(backup, "backup.json"))) {
      fs.rmSync(next, { recursive: true, force: true });
    } else {
      fs.rmSync(backup, { recursive: true, force: true });
      renameFile(next, backup);
    }
    fs.writeFileSync(statePath, JSON.stringify(manifest, null, 2));

    await refreshCommands(root);
    const reloads = reloadsFor(root, [...staged.keys(), ...plan.removed], plan.engine);
    const started = live ? startReloads(bridge, reloads, spawnImpl) : [];
    if (plan.engine && placeEngine(root, { swap: live, spawnImpl })) started.push("engine");
    return { ...base, applied: true, current: manifest.version, reloads, started, reloadWindow: reloads.window };
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

export function rollback(root = path.resolve(HERE, ".."), { reload = true, spawnImpl = defaultSpawn } = {}) {
  const bridge = path.join(root, "bridge");
  const backup = path.join(bridge, ".update-backup");
  const info = readJson(path.join(backup, "backup.json"), null);
  if (!info) return { ok: false, error: "no previous version is saved" };
  const added = info.added || [];
  for (const rel of info.files) replaceFile(path.join(root, safeRel(rel)), fs.readFileSync(path.join(backup, rel)));
  for (const rel of added) fs.rmSync(path.join(root, safeRel(rel)), { force: true });
  const live = reload && fs.existsSync(path.join(bridge, "flash.on"));
  const reloads = reloadsFor(root, [...info.files, ...added], info.engine);
  const started = live ? startReloads(bridge, reloads, spawnImpl) : [];
  if (info.engine) {
    replaceFile(path.join(root, ENGINE_DOWNLOAD_REL), fs.readFileSync(path.join(backup, ENGINE_REL)));
    if (placeEngine(root, { swap: live, spawnImpl })) started.push("engine");
  }
  fs.writeFileSync(path.join(bridge, STATE_NAME), JSON.stringify({ ...info.manifest, rolledBackFrom: info.toTag || `v${info.to}` }, null, 2));
  fs.rmSync(backup, { recursive: true, force: true });
  return { ok: true, restored: info.from, files: info.files.length, started, reloadWindow: reloads.window };
}

async function main(argv) {
  const json = argv.includes("--json");
  const rootArg = argv.indexOf("--root");
  const root = rootArg >= 0 ? path.resolve(argv[rootArg + 1]) : path.resolve(HERE, "..");
  const reload = !argv.includes("--no-reload");
  let result;
  try {
    if (argv.includes("--rollback")) result = rollback(root, { reload });
    else result = await runUpdate({ root, apply: argv.includes("--apply"), reload });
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
