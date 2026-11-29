/**
 * @proof-kind offline
 * §74 — static check: no live module uses a name that is not defined or
 * imported (TypeScript "Cannot find name" diagnostics, codes 2304 / 2552,
 * over the hot-reload module set with checkJs).
 *
 * Why: `node --check` only parses, and an ESM link check only validates the
 * names a file imports. A call to a function that was never imported (or a
 * typo, the §32 class: `opened.requestId` read before `opened` existed)
 * passes both and fails on the first real request. This catches it before a
 * reload. Uses the TypeScript compiler that ships inside Cursor (no install).
 *
 * Only these two codes are reported; untyped JS produces plenty of type
 * noise that says nothing about whether the code runs.
 * Usage: node bridge/_check_undefined_names.mjs [file ...]   (default: live set)
 */
import { createRequire } from "node:module";
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HOT_RELOAD_MODULES } from "./hot-reload-modules.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TS_PATHS = [
  path.join(process.env.LOCALAPPDATA || "", "Programs", "cursor", "resources", "app", "extensions", "node_modules", "typescript", "lib", "typescript.js"),
  // CI (the release workflow) installs typescript next to the repo instead.
  process.env.FLASH_TYPESCRIPT || "",
].filter(Boolean);
const tsPath = TS_PATHS.find((p) => existsSync(p));
if (!tsPath) {
  console.log("SKIP TypeScript not found inside the Cursor install; cannot run the undefined-name check");
  process.exit(0);
}
const ts = createRequire(import.meta.url)(tsPath);

const argFiles = process.argv.slice(2).map((f) => path.resolve(f));
const files = (argFiles.length ? argFiles : HOT_RELOAD_MODULES).filter((f) => /\.(mjs|js)$/.test(f));
const program = ts.createProgram(files, {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022,
  types: [],
  noResolve: true,
  skipLibCheck: true,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
});
const NODE_GLOBALS = new Set(["process", "Buffer", "require", "module", "__dirname", "__filename", "global", "setImmediate", "clearImmediate", "structuredClone"]);
let problems = 0;
for (const file of files) {
  const source = program.getSourceFile(file);
  if (!source) continue;
  for (const d of program.getSemanticDiagnostics(source)) {
    if (d.code !== 2304 && d.code !== 2552) continue;
    const name = /'([^']+)'/.exec(ts.flattenDiagnosticMessageText(d.messageText, " "))?.[1] || "";
    if (NODE_GLOBALS.has(name)) continue;
    const { line } = source.getLineAndCharacterOfPosition(d.start || 0);
    problems += 1;
    console.log(`FAIL ${path.relative(here, file)}:${line + 1} undefined name '${name}'`);
  }
}
console.log(`undefined-name check: ${files.length} files, ${problems} problem(s)`);
process.exit(problems ? 1 : 0);
