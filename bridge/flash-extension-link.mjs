#!/usr/bin/env node
/**
 * Keep Flash's extension installed across Cursor updates.
 *
 * Cursor's Inno/NSIS setup wipes `%USERPROFILE%\.cursor\extensions\` — the
 * folder AND `extensions.json` — so after an update Cursor starts with no
 * Flash pill, no controls, no status. The extension files themselves live in
 * the Flash install (`bridge\flash-switch`), so the repair is a link plus one
 * registry row, both of which this module rebuilds from the install.
 *
 * One source per fact: the repair lives here, and the installer, the scheduled
 * self-heal and the extension's own activate all call it. Before this module
 * the installer had its own copy of the link logic, and nothing rebuilt the
 * registry row at all.
 *
 * States (recorded for the panel and doctor via patch-state.mjs):
 *   linked        the folder is a junction to this install and the registry row exists
 *   unregistered  the link is right but Cursor's list does not include Flash
 *   not-linked    the folder is missing, a copy, or points somewhere else
 *   missing       this install has no flash-switch folder or extension.js
 *   no-registry   the extensions folder exists but has no readable extensions.json
 *
 *   node bridge/flash-extension-link.mjs --status --json   what is there now
 *   node bridge/flash-extension-link.mjs --apply --json    repair what is missing
 *   node bridge/flash-extension-link.mjs --apply --wait-lock --json
 *                                                          repair once Cursor has exited
 *                                                          (the self-heal path while an
 *                                                          update is running)
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordPatch } from "./patch-state.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function realFolder(value) {
  if (!value) return "";
  try { return fs.realpathSync.native(value).replace(/[\\/]+$/, "").toLowerCase(); } catch { return ""; }
}

/** Cursor's extension folder name is publisher.name-version, from the package. */
export function extensionIdentity(source = path.join(HERE, "flash-switch")) {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8")); } catch { /* missing */ }
  const publisher = String(pkg.publisher || "reversecursor");
  const name = String(pkg.name || "flash-switch");
  return {
    id: `${publisher}.${name}`,
    version: String(pkg.version || "0.0.10"),
    folder: `${publisher}.${name}-${pkg.version || "0.0.10"}`,
  };
}

export function extensionPaths({ source = path.join(HERE, "flash-switch"), home = os.homedir() } = {}) {
  const { id, version, folder } = extensionIdentity(source);
  const extensionsDir = path.join(home, ".cursor", "extensions");
  return { id, version, source, extensionsDir, folder, installed: path.join(extensionsDir, folder), registry: path.join(extensionsDir, "extensions.json") };
}

function readRegistry(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * What is on disk right now. `registry` is null when the file is absent or
 * unreadable, which is exactly the state a Cursor update leaves behind.
 */
export function inspect({ source, home } = {}) {
  const p = extensionPaths({ source, home });
  const hasSource = fs.existsSync(path.join(p.source, "extension.js")) && fs.existsSync(path.join(p.source, "package.json"));
  let linkType = "";
  let target = "";
  let hasExtensionJs = false;
  try {
    const st = fs.lstatSync(p.installed);
    linkType = st.isSymbolicLink() ? "SymbolicLink" : "";
    if (!linkType && st.isDirectory()) {
      // A junction reports as a directory on POSIX; on Windows lstat keeps the
      // reparse point. Ask Get-Item semantics through readlink as a fallback.
      try {
        const link = fs.readlinkSync(p.installed);
        if (link) linkType = "Junction";
      } catch { /* a real folder */ }
    }
    target = realFolder(p.installed);
    hasExtensionJs = fs.existsSync(path.join(p.installed, "extension.js"));
  } catch { /* missing */ }
  const registry = readRegistry(p.registry);
  const entry = registry ? registry.find((e) => e?.identifier?.id === p.id) : null;
  const targetIsThisInstall = Boolean(target) && target === realFolder(p.source);
  let state;
  if (!hasSource) state = "missing";
  else if (!hasExtensionJs || !targetIsThisInstall) state = "not-linked";
  else if (registry === null) state = "no-registry";
  else if (!entry) state = "unregistered";
  else state = "linked";
  return { ...p, hasSource, linkType, target, hasExtensionJs, targetIsThisInstall, registryExists: registry !== null, registered: Boolean(entry), entry, state };
}

function registryRow(p) {
  return {
    identifier: { id: p.id },
    version: p.version,
    location: { $mid: 1, path: p.installed.replace(/\\/g, "/"), scheme: "file" },
    relativeLocation: p.folder,
    metadata: { installedTimestamp: Date.now(), pinned: false, source: "vsix", flashRepair: true },
  };
}

/** Add or refresh Flash's one row; every other row is kept byte for byte. */
export function upsertRegistry(p) {
  const existing = readRegistry(p.registry);
  const list = Array.isArray(existing) ? existing : [];
  const at = list.findIndex((e) => e?.identifier?.id === p.id);
  if (at >= 0) list[at] = { ...list[at], ...registryRow(p), metadata: { ...list[at].metadata, ...registryRow(p).metadata } };
  else list.push(registryRow(p));
  fs.mkdirSync(p.extensionsDir, { recursive: true });
  const tmp = `${p.registry}.flash-new`;
  fs.writeFileSync(tmp, JSON.stringify(list), "utf8");
  fs.renameSync(tmp, p.registry);
  return list.length;
}

function junctionExists(installed, source) {
  const probe = path.join(source, `.junction-proof-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(probe, "ok");
    try {
      return fs.readFileSync(path.join(installed, path.basename(probe)), "utf8") === "ok";
    } finally {
      fs.rmSync(probe, { force: true });
    }
  } catch {
    return false;
  }
}

/**
 * Make the installed folder a junction to this install. Refuses to delete a
 * real folder that has files the install does not (that is not ours to
 * destroy); a folder whose files match is a stale copy left by an update and
 * is replaced.
 */
export function link(p) {
  fs.mkdirSync(p.extensionsDir, { recursive: true });
  if (fs.existsSync(p.installed)) {
    if (p.targetIsThisInstall && p.hasExtensionJs) return "already";
    const st = fs.lstatSync(p.installed);
    if (st.isDirectory() && !p.linkType) {
      const ours = ["extension.js", "control.js", "package.json"];
      const matches = ours.every((n) => {
        const a = path.join(p.installed, n);
        const b = path.join(p.source, n);
        try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
      });
      if (!matches) throw new Error(`installed folder ${p.installed} is a real folder with different contents; not replacing it`);
    }
    if (p.linkType) {
      try { fs.unlinkSync(p.installed); } catch { /* older junction: rmdir */ }
    }
    if (fs.existsSync(p.installed)) fs.rmSync(p.installed, { recursive: true, force: true });
  }
  let out;
  if (process.platform === "win32") {
    out = spawnSync("cmd", ["/c", "mklink", "/J", p.installed, p.source], { encoding: "utf8", windowsHide: true });
  } else {
    out = spawnSync("ln", ["-s", p.source, p.installed], { encoding: "utf8" });
  }
  if (!fs.existsSync(path.join(p.installed, "extension.js"))) {
    throw new Error(`could not link ${p.installed}: ${(out?.stderr || out?.stdout || "").trim() || "no output"}`);
  }
  if (process.platform === "win32" && !junctionExists(p.installed, p.source)) {
    throw new Error(`linked ${p.installed} but a file written to the source is not readable through it`);
  }
  return "linked";
}

function cursorRunning() {
  if (process.platform !== "win32") return false;
  try {
    const out = spawnSync("tasklist", ["/FI", "IMAGENAME eq Cursor.exe", "/NH", "/FO", "CSV"], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
    return String(out.stdout || "").split(/\r?\n/).some((l) => l.trim().startsWith('"Cursor.exe"'));
  } catch {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Inspect and (with apply) repair. `waitLock` waits while a Cursor window is
 * running before touching anything, because the running window holds the old
 * registry in memory and can write it back over a repair.
 */
export function repair({ source, home, apply = false, waitLock = false, waitMs = 10 * 60_000, pollMs = 3_000, record = true, isRunning = cursorRunning, sleep = sleepSync } = {}) {
  if (waitLock && isRunning()) {
    const deadline = Date.now() + waitMs;
    while (isRunning() && Date.now() < deadline) sleep(pollMs);
  }
  const before = inspect({ source, home });
  const result = { ...before, action: "report" };
  if (!apply) {
    if (record) recordPatch("extension", { state: before.state, target: before.installed, reason: null });
    return result;
  }
  if (!before.hasSource) {
    if (record) recordPatch("extension", { state: "missing", target: before.source, reason: "flash-switch folder missing" });
    return { ...before, state: "missing", action: "refused", ok: false, error: "flash-switch folder missing" };
  }
  const actions = [];
  try {
    if (before.state === "not-linked") {
      actions.push(`link:${link(before)}`);
    }
    const after = inspect({ source, home });
    if (after.state === "unregistered" || after.state === "no-registry") {
      const count = upsertRegistry({ ...after, ...extensionPaths({ source, home }) });
      actions.push(`registry:${count}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (record) recordPatch("extension", { state: "not-linked", target: before.installed, reason: message });
    return { ...before, state: "not-linked", action: "failed", ok: false, error: message, actions };
  }
  const after = inspect({ source, home });
  if (record) recordPatch("extension", { state: after.state, target: after.installed, actions });
  return { ...after, action: "repair", ok: after.state === "linked", actions, cursorRunning: isRunning() };
}

async function main(argv) {
  const json = argv.includes("--json");
  const apply = argv.includes("--apply");
  const waitLock = argv.includes("--wait-lock");
  const waitArg = argv.indexOf("--wait-ms");
  const waitMs = waitArg >= 0 ? Number(argv[waitArg + 1]) || 600_000 : undefined;
  let result;
  try {
    result = repair({ apply, waitLock, waitMs });
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (json) {
    const { entry, ...rest } = result;
    process.stdout.write(`${JSON.stringify(rest)}\n`);
  } else {
    process.stdout.write(`${result.state}${result.target ? ` ${result.target}` : ""}\n`);
  }
  process.exitCode = result.state === "linked" ? 0 : result.ok === false ? 1 : 2;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv.slice(2));
}
