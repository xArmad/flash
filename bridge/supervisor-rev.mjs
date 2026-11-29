/**
 * §74d 2026-11-07 — which code the running supervisor was started from.
 *
 * Measured: the live supervisor (pid 37552) started 2026-11-01 22:42 while
 * flash-supervisor.mjs had changed since (§67d keeper, §74 fixes), so the
 * skill-cap watcher it should run did not exist and the fixes were not live.
 * Nothing showed it. The supervisor now records a hash of its own files at
 * start; the panel (flash-switch/control.js supervisorStatus) recomputes it
 * and says "restart Flash" when they differ.
 *
 * The hash ignores line endings (a CRLF rewrite of an unchanged file is not
 * new code). The file list lives in supervisor-code.json, read by both sides.
 */
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const REV_FILE = "flash-supervisor.rev.json";

export function supervisorCodeFiles(dir) {
  const parsed = JSON.parse(readFileSync(path.join(dir, "supervisor-code.json"), "utf8"));
  return Array.isArray(parsed.files) ? parsed.files.map(String) : [];
}

export function supervisorCodeHash(dir) {
  const hash = createHash("sha256");
  for (const name of supervisorCodeFiles(dir)) {
    let text = "";
    try { text = readFileSync(path.join(dir, name), "utf8"); } catch { text = "<missing>"; }
    hash.update(`${name}\n${text.replace(/\r\n/g, "\n")}\n`);
  }
  return hash.digest("hex").slice(0, 16);
}

/** Called once by the supervisor at start. Never throws. */
export function writeSupervisorRev(dir, pid = process.pid) {
  try {
    const file = path.join(dir, REV_FILE);
    const tmp = `${file}.${pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid, startedAt: new Date().toISOString(), codeHash: supervisorCodeHash(dir) }));
    renameSync(tmp, file);
  } catch { /* the panel then reports the revision as unknown */ }
}
