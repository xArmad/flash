// s74: red test for _check_undefined_names.mjs. Writes a COPY of provider-host.mjs
// without an import to a temp folder and runs the check on it: it must fail and
// name the identifier.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const dir = mkdtempSync(path.join(os.tmpdir(), "s74-undef-"));
const copy = path.join(dir, "provider-host.mjs");
const src = readFileSync(path.join(here, "provider-host.mjs"), "utf8");
const anchor = 'import { createTurnRegistry, trackServer } from "./turn-registry.mjs";\n';
const broken = src.replace(anchor, "");
if (broken === src) { console.log("SKIP anchor not found"); process.exit(1); }
writeFileSync(copy, broken);
const run = spawnSync(process.execPath, [path.join(here, "_check_undefined_names.mjs"), copy], { encoding: "utf8" });
rmSync(dir, { recursive: true, force: true });
const caught = run.status !== 0 && /undefined name 'createTurnRegistry'/.test(run.stdout);
console.log(run.stdout.trim());
console.log(caught ? "RED as expected: the missing import is caught" : "MISSED: the check did not catch the missing import");
process.exit(caught ? 0 : 1);
