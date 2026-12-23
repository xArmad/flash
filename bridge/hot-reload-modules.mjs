/**
 * The modules a provider-host respawn hot-swaps: everything the host process
 * runs (provider-host.mjs and its imports, which include every provider
 * transport).
 *
 * provider-host.mjs fingerprints these for /health.revision;
 * _reload_slot_now.mjs checks them before it kills the host.
 *
 * §73 2026-11-07 made this one shared list instead of two copies.
 * §74 2026-11-07: the list is now DERIVED from the import graph instead of
 * typed by hand. The §73 hand list already missed context-dedupe, stale-elide,
 * revert-refusal, cache-keepalive, routing and go-accounts, so editing them
 * never bumped the revision and never ran a preflight. A module that is
 * imported is listed; there is nothing to forget.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Root of the live graph: the provider host and every transport it mounts. */
export const LIVE_ENTRIES = Object.freeze(["provider-host.mjs"]);

// static `import … from "./x"`, `export … from "./x"`, dynamic `import("./x")`
const RELATIVE_IMPORT = /(?:\bimport\s[^'"`;]*?\bfrom\s*|\bexport\s[^'"`;]*?\bfrom\s*|\bimport\s*\(\s*)["'](\.\/[^"']+)["']/g;

/** Relative module names imported by one source text (extensionless -> .ts). */
export function relativeImports(source) {
  const out = new Set();
  for (const match of String(source).matchAll(RELATIVE_IMPORT)) {
    const name = match[1].slice(2);
    out.add(/\.(mjs|js|ts)$/.test(name) ? name : `${name}.ts`);
  }
  return [...out];
}

/** Transitive closure of relative imports from `entries`, as sorted file names. */
export function liveModuleNames(entries = LIVE_ENTRIES, dir = HERE) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    let source;
    try { source = readFileSync(path.join(dir, name), "utf8"); } catch { continue; }
    seen.add(name);
    stack.push(...relativeImports(source));
  }
  return [...seen].sort();
}

/**
 * Fingerprint of the live code in `dir`, from names and bytes only: the host
 * reports the one it started from, and the updater compares it with the disk.
 */
export function liveRevision(dir = HERE) {
  const hash = createHash("sha1");
  for (const name of liveModuleNames(LIVE_ENTRIES, dir)) {
    hash.update(`${name}\n`);
    try { hash.update(readFileSync(path.join(dir, name))); } catch { hash.update("missing"); }
  }
  return hash.digest("hex").slice(0, 16);
}

export const HOT_RELOAD_MODULES = Object.freeze(liveModuleNames().map((name) => path.join(HERE, name)));
