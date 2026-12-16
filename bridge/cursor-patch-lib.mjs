/**
 * §74d 2026-11-07 — shared helpers for the three Cursor patchers
 * (patch-skill-desc-cap, patch-chat-usage-strip, patch-context-usage).
 *
 * Before: each patcher carried its own copy of cursorProcesses, fileInfo,
 * readTarget, parseArgs and emit (~27 % of the 2263 lines were copies), and
 * each had the same two latent faults:
 *   - --revert copied a backup taken once, before some LATER Cursor update,
 *     over the current bundle (and reported success): an old Cursor build
 *     written over a new one.
 *   - the context patcher removed a stale version "from its marker to end of
 *     file", which also removed the strip patch when that was appended after.
 *
 * Now: an appended patch is ONE line (marker + IIFE), so applying a new
 * version and reverting both remove exactly that patch's lines
 * (removeIifeLines) and nothing else; revert no longer needs the backup at
 * all. The backup is still kept as a disaster copy, re-taken whenever the
 * unpatched base changes (a Cursor update), never left behind on an old build.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * The `resources\app` folder of the Cursor build that actually runs.
 *
 * Measured 2026-12-16: Cursor 3.33.34 updated itself into
 * `%LOCALAPPDATA%\Programs\cursor\_\` and runs from there
 * (`_\Cursor.exe`, every Cursor process), while
 * `Programs\cursor\resources\app` still holds the previous build, 3.33.23,
 * which nothing loads. Every patcher wrote to that dead copy for nine days:
 * patches were "applied" and Cursor never saw them.
 *
 * Order: a running Cursor.exe's own folder; else the install with the highest
 * `package.json` version among the known layouts. `FLASH_CURSOR_APP` overrides
 * (proofs).
 */
export function cursorAppRoot({ running, base = defaultInstallBase() } = {}) {
  if (process.env.FLASH_CURSOR_APP) return process.env.FLASH_CURSOR_APP;
  // Only a running Cursor inside `base` counts: a proof that points
  // LOCALAPPDATA at a sandbox must never resolve to the real install.
  const inBase = (exe) => path.resolve(exe).toLowerCase().startsWith(path.resolve(base).toLowerCase() + path.sep);
  for (const exe of (running ?? runningCursorExes()).filter(inBase)) {
    const app = path.join(path.dirname(exe), "resources", "app");
    if (fs.existsSync(path.join(app, "package.json"))) return app;
  }
  const candidates = [path.join(base, "_", "resources", "app"), path.join(base, "resources", "app")]
    .filter((app) => fs.existsSync(path.join(app, "package.json")))
    .map((app) => ({ app, version: appVersion(app) }));
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0]?.app || path.join(base, "resources", "app");
}

export function defaultInstallBase() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "cursor");
}

function appVersion(app) {
  try { return String(JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version || "0"); } catch { return "0"; }
}

export function compareVersions(a, b) {
  const x = String(a).split(".").map(Number);
  const y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Executable paths of running Cursor.exe processes (Windows); [] elsewhere or on error. */
export function runningCursorExes() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='Cursor.exe'\" | Select-Object -ExpandProperty ExecutablePath -Unique"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 20_000 },
    );
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** A path under the running build's `out\vs\workbench`. */
export function workbenchFile(name) {
  return path.join(cursorAppRoot(), "out", "vs", "workbench", name);
}

export function cursorProcesses() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "tasklist",
      ["/FI", "IMAGENAME eq Cursor.exe", "/NH", "/FO", "CSV"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 15_000 },
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('"Cursor.exe"'))
      .map((line) => {
        const parts = line.split('","').map((p) => p.replace(/^"|"$/g, ""));
        return { image: parts[0], pid: Number(parts[1]) };
      });
  } catch {
    return [];
  }
}

export function fileInfo(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, size: st.size, mtime: st.mtime.toISOString() };
  } catch {
    return { exists: false };
  }
}

export function readTarget(target) {
  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target, "utf8");
}

/** --apply / --revert / --json / --help, plus --target (when `defaultTarget` is given). */
export function parsePatchArgs(argv, defaultTarget = null) {
  const out = { apply: false, revert: false, json: false };
  if (defaultTarget !== null) out.target = defaultTarget;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case "--apply": out.apply = true; break;
      case "--revert": out.revert = true; break;
      case "--json": out.json = true; break;
      case "--help": case "-h": out.help = true; break;
      default:
        if (defaultTarget !== null && a === "--target") {
          out.target = argv[++i];
          if (!out.target) out.bad = "--target needs a path";
        } else if (defaultTarget !== null && a.startsWith("--target=")) {
          out.target = a.slice("--target=".length);
        } else {
          out.bad = a;
        }
    }
  }
  return out;
}

export function emit(row, asJson) {
  if (asJson) {
    process.stdout.write(JSON.stringify(row, null, 2) + "\n");
    return;
  }
  for (const key of Object.keys(row)) {
    const v = row[key];
    const s = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
    process.stdout.write(`${key}: ${s}\n`);
  }
}

/**
 * Remove every appended line that starts with a match of `markerRe` (with the
 * line break before it). Other patches' lines and Cursor's own code stay
 * byte for byte. `markerRe` must not be global-stateful across calls.
 */
export function removeIifeLines(src, markerRe) {
  // Each patcher appends exactly "\n" + marker + body + "\n"; removing that
  // same span makes apply-then-revert a byte-exact round trip.
  const re = new RegExp(`\\n(?:${markerRe.source})[^\\n]*\\n?`, "g");
  return String(src).replace(re, "");
}

/** True when `src` holds a line starting with a `markerRe` match. */
export function hasIifeLine(src, markerRe) {
  return new RegExp(`(?:^|\\n)(?:${markerRe.source})`).test(String(src));
}

/**
 * Keep `bakPath` equal to `base` (the bundle without this patch). Written
 * only when it differs (a Cursor update changed the base), so a revert
 * fallback can never restore an older build. Returns "same" | "written".
 */
export function rebaseBackup(bakPath, base) {
  try {
    const st = fs.statSync(bakPath);
    if (st.size === Buffer.byteLength(base, "utf8") && fs.readFileSync(bakPath, "utf8") === base) return "same";
  } catch { /* missing: write it */ }
  fs.writeFileSync(bakPath, base, "utf8");
  return "written";
}

/** Write errors become the same row shape every patcher used. */
export function writeFailure(err, verb) {
  return {
    ok: false,
    error: err && err.code === "EBUSY" ? "cursor-locking-file" : "write-failed",
    errno: err && err.code,
    message: err && err.message,
    running: cursorProcesses(),
    note: `Windows denied the write. Close every Cursor window, then re-run ${verb}. Do not taskkill.`,
  };
}
