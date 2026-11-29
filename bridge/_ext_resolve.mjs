/**
 * Resolve hook for proofs that load the Pi extension the way Pi does.
 *
 * `pi-cursor-bridge.ts` imports `@earendil-works/pi-ai` and
 * `@earendil-works/pi-coding-agent` as bare specifiers. Pi registers those for
 * its loader; the extension also sits in `bridge/`, which has no node_modules
 * above it, so a plain `import()` of the .ts file from a proof cannot resolve
 * them. The proof registers this hook first so it loads the same installed
 * package the worker uses, not a copy.
 *
 * These packages are ESM-only with an `exports` map that has no `require`
 * condition, so `createRequire(...).resolve` cannot find them. This reads the
 * map and picks the `import` target.
 *
 * Used by `_proof_effort_directive.mjs`. Not loaded by the product. It is not
 * named `_proof_*` because it is a loader hook, not a test.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const npm = path.join(process.env.APPDATA || "", "npm", "node_modules", "@earendil-works");
const candidates = {
  "@earendil-works/pi-ai": [
    path.join(npm, "pi-ai"),
    path.join(npm, "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai"),
  ],
  "@earendil-works/pi-coding-agent": [path.join(npm, "pi-coding-agent")],
  // Pi aliases the TypeBox v1 package for extensions; plain Node proofs need
  // the same alias because bridge/ has no node_modules above it.
  typebox: [path.join(npm, "pi-coding-agent", "node_modules", "typebox")],
};

function entryFor(dir) {
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  let target = pkg.exports;
  if (target && typeof target === "object" && target["."] !== undefined) target = target["."];
  if (target && typeof target === "object") {
    target = target.import || target.module || target.default || target.require;
  }
  if (typeof target !== "string") target = pkg.module || pkg.main;
  if (typeof target !== "string") return null;
  const file = path.join(dir, target);
  return existsSync(file) ? file : null;
}

const mapped = new Map();
for (const [name, dirs] of Object.entries(candidates)) {
  for (const dir of dirs) {
    if (!existsSync(path.join(dir, "package.json"))) continue;
    const file = entryFor(dir);
    if (file) {
      mapped.set(name, pathToFileURL(file).href);
      break;
    }
  }
}

// Pi's own loader resolves extensionless relative imports like
// `./pi-cursor-memory` to the sibling `.ts` and transforms it. Default Node ESM
// does not. When a proof loads `pi-cursor-bridge.ts` through this hook, mimic
// Pi's behaviour for sibling imports so the shipped source does not need
// test-only extensions. Only kicks in when the specifier has no extension and
// the next hook would otherwise fail to find a file.
import { fileURLToPath } from "node:url";

const EXT_CANDIDATES = [".ts", ".mts", ".mjs", ".js"];

export async function resolve(specifier, context, next) {
  const url = mapped.get(specifier);
  if (url) return { url, shortCircuit: true };
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !path.extname(specifier) &&
    context.parentURL
  ) {
    const parentDir = path.dirname(fileURLToPath(context.parentURL));
    const base = path.resolve(parentDir, specifier);
    for (const ext of EXT_CANDIDATES) {
      if (existsSync(base + ext)) {
        return { url: pathToFileURL(base + ext).href, shortCircuit: true };
      }
    }
  }
  return next(specifier, context);
}
