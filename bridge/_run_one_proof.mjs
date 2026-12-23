/**
 * §75 2026-11-07 — run ONE proof exactly as `_run_proofs.mjs --offline` would
 * (net guard, sandboxed wire log / state / OAuth token / pipeline log) and
 * print its full output. The suite runner only prints ok/FAIL per file, so a
 * red check inside a proof was invisible without re-creating the sandbox by
 * hand. Usage: node bridge/_run_one_proof.mjs _proof_retry_transient.mjs
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { offlineEnv } from "./proof-sandbox.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2];
if (!file) {
  console.error("usage: node _run_one_proof.mjs <_proof_x.mjs>");
  process.exit(2);
}
const sandbox = mkdtempSync(path.join(os.tmpdir(), "flash-proof-one-"));
const result = spawnSync(process.execPath, [path.resolve(here, file)], { cwd: here, env: offlineEnv(sandbox), encoding: "utf8", windowsHide: true });
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
rmSync(sandbox, { recursive: true, force: true });
process.exit(result.status ?? 1);
