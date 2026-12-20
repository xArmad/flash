/**
 * The files a Flash release ships, derived from the code (one source per fact):
 * start at the entry points a user's machine runs, follow every relative
 * import and every quoted file name that names a tracked file next to the
 * referencing file or in bridge/. Proofs, probes and agent notes are not
 * reachable from an entry point, so they never reach a user (they quote the
 * owner's paths and account fixtures).
 *
 * `listTracked` is injected so a proof can drive this without git.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..");

export const RELEASE_ENTRIES = Object.freeze([
  "bridge/flash.ps1",
  "bridge/flash-switch/package.json",
  "bridge/flash-switch/extension.js",
  "bridge/flash-switch/control.js",
  "bridge/flash-switch/burn-rate.mjs",
  "bridge/flash-supervisor.mjs",
  "bridge/supervisor-code.json",
  "bridge/provider-host.mjs",
  "bridge/flash-update.mjs",
  "bridge/flash-extension-link.mjs",
  "bridge/goal.mjs",
  "bridge/goal-hook.mjs",
  "bridge/goal-ask.mjs",
  "bridge/engine-port.mjs",
  "bridge/goal-hook-entry.mjs",
  "bridge/goal-status.mjs",
  "bridge/goal-native.mjs",
  "bridge/_install_goal_user_hooks.mjs",
  "bridge/install.ps1",
  "bridge/pack-extension.mjs",
  "bridge/licenses/cursor-byok.txt",
]);

const TEXT = /\.(mjs|js|cjs|ts|ps1|py|cmd|json)$/i;
const RELATIVE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`](\.{1,2}\/[^"'`]+)["'`]/g;
// .vbs is named so a launcher a script starts (flash-selfheal-launch.vbs) ships:
// it was left out once, and every fresh install flashed a console each minute.
const QUOTED_NAME = /["'`]([A-Za-z0-9_.\-]+(?:[\\/][A-Za-z0-9_.\-]+)*\.(?:mjs|js|cjs|ps1|py|cmd|json|vbs))["'`]/g;

export function gitTracked(root = REPO_ROOT, ref = "") {
  const args = ref ? ["ls-tree", "-r", "--name-only", ref] : ["ls-files", "--cached", "--others", "--exclude-standard"];
  const out = execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64e6 });
  return out.split("\n").filter(Boolean);
}

/** Files `source` (at repo path `file`) refers to, as repo paths that are tracked. */
export function referencedFiles(file, source, tracked) {
  const dir = path.posix.dirname(file);
  const found = new Set();
  const add = (candidate) => {
    const norm = path.posix.normalize(candidate.replace(/\\/g, "/"));
    if (tracked.has(norm)) { found.add(norm); return true; }
    return false;
  };
  for (const m of source.matchAll(RELATIVE)) {
    const target = path.posix.join(dir, m[1]);
    add(target) || add(`${target}.mjs`) || add(`${target}.js`) || add(`${target}.ts`);
  }
  for (const m of source.matchAll(QUOTED_NAME)) {
    const name = m[1].replace(/\\/g, "/");
    add(path.posix.join(dir, name)) || add(path.posix.join("bridge", name)) || add(name);
  }
  return [...found];
}

/** Source text with comments blanked, so a file named only in prose is not shipped. */
export function stripComments(file, source) {
  if (/\.ps1$/i.test(file)) return source.replace(/<#[\s\S]*?#>/g, "").replace(/(^|\s)#.*$/gm, "$1");
  if (/\.(mjs|js|cjs|ts)$/i.test(file)) return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  return source;
}

const NEVER_SHIPPED = /(^|\/)_(proof|probe|audit|s\d)|\.log$/;

export function releaseFiles({ root = REPO_ROOT, entries = RELEASE_ENTRIES, tracked = gitTracked(root), read = (f) => readFileSync(path.join(root, f), "utf8") } = {}) {
  const trackedSet = tracked instanceof Set ? tracked : new Set(tracked);
  const seen = new Set();
  const stack = entries.filter((e) => trackedSet.has(e));
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!TEXT.test(file)) continue;
    let source = "";
    try { source = stripComments(file, read(file)); } catch { continue; }
    for (const next of referencedFiles(file, source, trackedSet)) {
      if (!seen.has(next) && !NEVER_SHIPPED.test(next)) stack.push(next);
    }
  }
  return [...seen].sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = releaseFiles();
  for (const f of files) console.log(f);
  console.error(`files=${files.length}`);
}
