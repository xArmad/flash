/**
 * Proof: _run_proofs.mjs refuses to spawn when free RAM is below the
 * --min-free-mb threshold, unless --force is passed. Guards against the
 * 2026-11-01 OOM wave recurring.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "_run_proofs.mjs");

function run(extraArgs) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [runner, "--offline", "--only=__does_not_exist__", ...extraArgs],
      { cwd: here, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("exit", (code) => resolve({ code, out }));
  });
}

let pass = 0;
let fail = 0;
function check(label, cond, detail = "") {
  if (cond) {
    console.log(`  OK   ${label}${detail ? "  — " + detail : ""}`);
    pass++;
  } else {
    console.log(`  FAIL ${label}${detail ? "  — " + detail : ""}`);
    fail++;
  }
}

// A: an impossibly high threshold must trip the gate.
const high = await run(["--min-free-mb=9999999"]);
check("A1: impossible threshold exits non-zero", high.code !== 0, `code=${high.code}`);
check("A2: exit code is 2 (preflight, not failed proofs)", high.code === 2, `code=${high.code}`);
check("A3: stderr names the threshold", /below threshold 9999999 MB/.test(high.out));
check("A4: stderr suggests --force", /--force/.test(high.out));
check("A5: no proofs ran (nothing to count)", !/proofs: \d+\/\d+ passed/.test(high.out));

// B: --force must override the gate; empty --only=__does_not_exist__ matches
// zero proofs so the sweep exits 0 after preflight.
const forced = await run(["--min-free-mb=9999999", "--force"]);
check("B1: --force overrides preflight", forced.code === 0, `code=${forced.code}`);
check("B2: preflight line prints [--force]", /\[--force\]/.test(forced.out));
check("B3: runner proceeded to the proof list", /mode=offline proofs=0 of/.test(forced.out));

// C: a low threshold leaves the gate open on a healthy box.
const low = await run(["--min-free-mb=1"]);
check("C1: low threshold passes preflight", low.code === 0, `code=${low.code}`);
check("C2: preflight line prints without --force tag", /preflight: free RAM \d+ MB/.test(low.out) && !/\[--force\]/.test(low.out));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
