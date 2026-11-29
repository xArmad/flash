// s74 audit: static import graph of bridge/ product modules (non-underscore).
// Prints, for each module: who imports it (static or dynamic), and whether it
// is reachable from the live entrypoints. Read-only; writes nothing.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dirname;
const files = readdirSync(DIR).filter((f) => /\.(mjs|ts|js)$/.test(f));
const product = files.filter((f) => !f.startsWith("_"));
const extDir = join(DIR, "flash-switch");
const extFiles = readdirSync(extDir).filter((f) => /\.(js|mjs)$/.test(f)).map((f) => `flash-switch/${f}`);

const edges = new Map(); // from -> Set(to)
const RE = /(?:import\s[^'"]*?from\s*|import\s*\(\s*|require\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
function scan(rel) {
  const src = readFileSync(join(DIR, rel), "utf8");
  const out = new Set();
  for (const m of src.matchAll(RE)) {
    let t = m[1].replace(/^\.\//, "");
    if (rel.startsWith("flash-switch/")) t = t.startsWith("../") ? t.slice(3) : `flash-switch/${t}`;
    out.add(t);
  }
  // spawn/fork/node <file>.mjs references (child processes)
  for (const m of src.matchAll(/["'`]([A-Za-z0-9_.-]+\.mjs)["'`]/g)) {
    if (m[1] !== rel && files.includes(m[1])) out.add(`(ref) ${m[1]}`);
  }
  edges.set(rel, out);
}
for (const f of [...product, ...extFiles]) scan(f);

const ENTRY = ["provider-host.mjs", "flash-supervisor.mjs", "flash-switch/extension.js", "skill-cap-watcher.mjs"];
const reach = new Set();
const stack = [...ENTRY];
while (stack.length) {
  const f = stack.pop();
  if (reach.has(f)) continue;
  reach.add(f);
  for (const t of edges.get(f) || []) stack.push(t.replace(/^\(ref\) /, ""));
}
const importers = new Map();
for (const [from, tos] of edges) for (const t of tos) {
  const k = t.replace(/^\(ref\) /, "");
  if (!importers.has(k)) importers.set(k, []);
  importers.get(k).push(t.startsWith("(ref)") ? `${from}(ref)` : from);
}
const proofRefs = new Map();
for (const f of files.filter((f) => f.startsWith("_"))) {
  const src = readFileSync(join(DIR, f), "utf8");
  for (const m of src.matchAll(RE)) {
    const k = m[1].replace(/^\.\//, "");
    proofRefs.set(k, (proofRefs.get(k) || 0) + 1);
  }
}
console.log("LIVE (reachable from entrypoints):");
for (const f of [...product, ...extFiles].filter((f) => reach.has(f)).sort())
  console.log(`  ${f.padEnd(34)} <- ${(importers.get(f) || ["ENTRY"]).join(", ")}  [proofs:${proofRefs.get(f) || 0}]`);
console.log("\nNOT REACHABLE from entrypoints:");
for (const f of product.filter((f) => !reach.has(f)).sort())
  console.log(`  ${f.padEnd(34)} <- ${(importers.get(f) || ["-"]).join(", ")}  [proofs:${proofRefs.get(f) || 0}]`);
