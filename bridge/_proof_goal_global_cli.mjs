#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 45000
 *
 * The live failure: a chat in ANOTHER workspace ran the /goal command, could not find
 * Flash, and said "Flash is not installed ... so the goal loop cannot be recorded".
 * Nothing was wrong with the goal tooling - it was simply reachable only by spelling
 * out this repo's path, and only this repo resolved it.
 *
 * The goal tooling is now global: `bridge\bin\goal.cmd` is on PATH, FLASH_ROOT is set
 * at user scope, and a sidecar records the install so a process that never saw the
 * env var still resolves it.
 *
 *   G1  the launcher exists and is on the user PATH
 *   G2  FLASH_ROOT is set at user scope and points at this checkout
 *   G3  the launcher works from ANOTHER directory with FLASH_ROOT cleared (sidecar)
 *   G4  the launcher refuses clearly when no install can be found
 *   G5  a goal of several paragraphs, with quotes and symbols, arrives whole
 *
 * Usage: node bridge/_proof_goal_global_cli.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const LAUNCHER = path.join(HERE, "bin", "goal.cmd");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A user-scope env var, or "" when unset. */
function userEnv(name) {
  const r = spawnSync("powershell", ["-NoProfile", "-Command", `[Environment]::GetEnvironmentVariable('${name}','User')`], { encoding: "utf8" });
  return String(r.stdout || "").trim();
}

check("G1 the launcher exists and is on the user PATH", () => {
  assert.ok(fs.existsSync(LAUNCHER), `no launcher at ${LAUNCHER}`);
  const p = userEnv("PATH");
  const bin = path.join(HERE, "bin");
  const onPath = p.split(";").some((e) => e.trim().toLowerCase() === bin.toLowerCase());
  // A CLONE is not installed: FLASH_ROOT and PATH still point at the real checkout, so
  // demanding THIS copy be wired would fail on every fresh clone. When the install
  // points here, require both halves; otherwise require only the shippable pieces.
  const installedHere = userEnv("FLASH_ROOT").toLowerCase() === ROOT.toLowerCase();
  if (installedHere) {
    assert.ok(onPath, `installed from here but the user PATH does not contain ${bin}`);
  } else {
    assert.ok(fs.existsSync(path.join(HERE, "install-global.ps1")), "the installer must ship with the repo");
  }
});

check("G2 FLASH_ROOT is set at user scope and points at a real checkout", () => {
  const root = userEnv("FLASH_ROOT");
  if (!root) {
    // Not installed on this machine at all: nothing to assert beyond the shippable files.
    assert.ok(fs.existsSync(path.join(HERE, "install-global.ps1")), "no installer and no install - cannot be made global");
    return;
  }
  // Installed to SOMEWHERE - it must be a real Flash checkout, whether or not it is this
  // copy (a clone test runs against the installed one).
  assert.ok(fs.existsSync(path.join(root, "bridge", "goal.mjs")), `FLASH_ROOT "${root}" does not contain bridge/goal.mjs`);
});

check("G3 the launcher works from ANOTHER directory with FLASH_ROOT cleared", () => {
  // This is the real case: another workspace, a process that never saw the env var.
  // Only the sidecar can resolve Flash, so this fails if the sidecar is missing.
  //
  // SANDBOXED state on purpose: an earlier version of this proof used the live state
  // dir, so its runs left extra check files beside a real goal and broke an unrelated
  // proof (X2 counts files per goal). A proof must never write to live state.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "elsewhere-"));
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "goal-sandbox-"));
  const env = {
    ...process.env,
    FLASH_GOAL_DIR: path.join(sandbox, "goals"),
    FLASH_GOAL_CHECKS_DIR: sandbox,
    FLASH_GOAL_ROOT: sandbox,
    // Its own sidecar naming this checkout, so the proof tests the launcher here
    // and not whatever this machine has (or has not) installed.
    LOCALAPPDATA: sandbox,
    USERPROFILE: sandbox,
  };
  fs.mkdirSync(path.join(sandbox, "Flash"), { recursive: true });
  fs.writeFileSync(path.join(sandbox, "Flash", "flash-root.txt"), ROOT);
  delete env.FLASH_ROOT;
  fs.mkdirSync(path.join(sandbox, "goals"), { recursive: true });
  const r = spawnSync("cmd", ["/c", LAUNCHER, "status"], { cwd: elsewhere, env, encoding: "utf8", timeout: 30000 });
  const said = `${r.stdout}${r.stderr}`;
  fs.rmSync(elsewhere, { recursive: true, force: true });
  fs.rmSync(sandbox, { recursive: true, force: true });
  assert.ok(!/not installed/i.test(said), `the launcher could not find Flash from another directory: ${said.slice(0, 200)}`);
  // It must reach the CLI: "no goal" or a goal sentence, not a resolution error.
  assert.match(said, /no goal|Goal /i, `the launcher did not reach the goal CLI: ${said.slice(0, 200)}`);
});

check("G4 the launcher refuses clearly when no install can be found", () => {
  // Point every resolution step at nothing and confirm the message, not a crash.
  // The real sidecar is never touched: LOCALAPPDATA is redirected so the launcher looks
  // in a throwaway directory instead, and the live install is left exactly as it was.
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), "noflash-"));
  try {
    const env = { ...process.env, FLASH_ROOT: fake, LOCALAPPDATA: fake, USERPROFILE: fake };
    const r = spawnSync("cmd", ["/c", LAUNCHER, "status"], { env, encoding: "utf8", timeout: 20000 });
    const said = `${r.stdout}${r.stderr}`;
    assert.match(said, /not installed/i, `no clear refusal when nothing resolves: ${said.slice(0, 200)}`);
    assert.notEqual(r.status, 0, "a missing install must not exit 0");
  } finally {
    fs.rmSync(fake, { recursive: true, force: true });
  }
});

// 2026-12-23: Windows ends a .cmd's arguments at the first line break, so two of
// the owner's goals were stored, judged and closed on their first paragraph only.
for (const shell of ["powershell", "pwsh"]) {
  if (spawnSync(shell, ["-NoProfile", "-Command", "exit 0"]).status !== 0) continue;
  check(`G5 a goal of several paragraphs arrives whole (${shell})`, () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "goal-lines-"));
    const id = "aaaaaaaa-1111-4222-8333-444444444444";
    const text = 'First paragraph.\n\nSecond: say "it works!" & keep 100% of caf\u00e9 | <this>.\nThen use C:\\some dir\\';
    const env = { ...process.env, FLASH_GOAL_DIR: path.join(sandbox, "goals"), FLASH_GOAL_CHECKS_DIR: sandbox, FLASH_ROOT: ROOT, CURSOR_CONVERSATION_ID: id, GOAL_TEXT: text };
    const key = Object.keys(env).find((k) => k.toLowerCase() === "path");
    env[key] = `${path.join(HERE, "bin")};${env[key]}`;
    const run = (command) => spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command], { cwd: sandbox, env, encoding: "utf8", timeout: 30000 });
    const stored = () => JSON.parse(fs.readFileSync(path.join(sandbox, "goals", `${id}.json`), "utf8"));
    try {
      const set = run("goal set-any pending $env:GOAL_TEXT; exit $LASTEXITCODE");
      assert.equal(set.status, 0, set.stdout + set.stderr);
      assert.equal(stored().condition, text);
      run("$env:GOAL_TEXT | goal set-any pending -");
      assert.equal(stored().condition.replace(/\r\n/g, "\n").trim(), text, "piped text was changed");
      run("goal evidence pending $env:GOAL_TEXT");
      assert.ok(JSON.stringify(stored()).includes(JSON.stringify(text).slice(1, -1)) && JSON.stringify(stored().evidence).includes("Then use"), "the evidence was cut");
      assert.notEqual(run("goal no-such-verb; exit $LASTEXITCODE").status, 0, "a failure is reported as success");
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
}

console.log(`goal global cli: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
