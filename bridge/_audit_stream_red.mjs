// s74: red test for _proof_s74_stream_errors.mjs. Copies bridge/*.mjs|ts|md to
// a temp folder, puts the PRE-§74 stream handling back into the COPY of
// claude-desktop.mjs (error events dropped, synthetic end_turn on a cut), and
// runs the proof there: E1 and E2 must fail. The live files are only read.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const dir = mkdtempSync(path.join(os.tmpdir(), "s74-streamred-"));
for (const f of readdirSync(here)) if (/\.(mjs|ts|md)$/.test(f)) copyFileSync(path.join(here, f), path.join(dir, f));
const file = path.join(dir, "claude-desktop.mjs");
let src = readFileSync(file, "utf8");
const edits = [
  ['  "error",\n]);', "]);"],
  ['          if (event.type === "error") {', '          if (false && event.type === "error") {'],
  ["        if (apiStream) writeEvent(res, streamCutError(\"connection closed\"));\n        else finish", "        finish"],
];
for (const [from, to] of edits) {
  if (!src.includes(from)) { console.log(`SKIP anchor not found: ${from.slice(0, 40)}`); process.exit(1); }
  src = src.replace(from, to);
}
writeFileSync(file, src);
const run = spawnSync(process.execPath, [`--import=${pathToFileURL(path.join(dir, "_proof_net_guard.mjs")).href}`, "_proof_s74_stream_errors.mjs"], { cwd: dir, encoding: "utf8", timeout: 300_000 });
rmSync(dir, { recursive: true, force: true });
const out = String(run.stdout);
console.log(out.split("\n").filter((l) => /PASS|FAIL|passed/.test(l)).join("\n"));
const red = /FAIL E1/.test(out) && /FAIL E2/.test(out) && /PASS E3/.test(out);
console.log(red ? "RED as expected on the pre-§74 relay" : "NOT RED: the proof does not separate old and new behaviour");
process.exit(red ? 0 : 1);
