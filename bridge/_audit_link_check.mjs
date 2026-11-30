// s74 audit: LINK-check ES modules without evaluating them (no server starts,
// no side effects). Catches "imports a named export that no longer exists",
// which `node --check` cannot see. Needs --experimental-vm-modules.
// Usage: node --experimental-vm-modules bridge/_audit_link_check.mjs <file.mjs> [...]
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const cache = new Map();
const context = vm.createContext({});
async function load(file) {
  const key = path.resolve(file);
  if (cache.has(key)) return cache.get(key);
  const mod = new vm.SourceTextModule(readFileSync(key, "utf8"), { identifier: pathToFileURL(key).href, context });
  cache.set(key, mod);
  return mod;
}
async function linker(specifier, referencing) {
  if (specifier.startsWith("node:") || !/^(\.|\/|[A-Za-z]:|file:)/.test(specifier)) {
    // builtins / packages: synthesize a module exposing the real export names
    const req = createRequire(fileURLToPath(referencing.identifier));
    let ns;
    try { ns = await import(specifier.startsWith("node:") ? specifier : pathToFileURL(req.resolve(specifier)).href); } catch { ns = await import(specifier); }
    const names = Object.keys(ns);
    return new vm.SyntheticModule(names, function () { for (const n of names) this.setExport(n, ns[n]); }, { context, identifier: specifier });
  }
  if (specifier.startsWith("file:")) {
    // absolute package URL (the old slot imports the engine's dist/index.js this way)
    const ns = await import(specifier);
    const names = Object.keys(ns);
    return new vm.SyntheticModule(names, function () { for (const n of names) this.setExport(n, ns[n]); }, { context, identifier: specifier });
  }
  const base = path.dirname(fileURLToPath(referencing.identifier));
  return load(path.resolve(base, specifier));
}
let failed = 0;
for (const file of process.argv.slice(2)) {
  try {
    const mod = await load(file);
    if (mod.status === "unlinked") await mod.link(linker);
    console.log(`LINK OK   ${path.basename(file)}`);
  } catch (error) {
    failed += 1;
    console.log(`LINK FAIL ${path.basename(file)}: ${String(error?.message || error).split("\n")[0]}`);
  }
}
process.exit(failed ? 1 : 0);
