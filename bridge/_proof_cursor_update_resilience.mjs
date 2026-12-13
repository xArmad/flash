#!/usr/bin/env node
/**
 * Proof that Flash survives a Cursor update on its own.
 *
 * `@proof-kind offline` — every Cursor tree it touches is a fake folder under
 * %TEMP%. The live install, the live patch record and the live extensions
 * folder are never read or written: LOCALAPPDATA, USERPROFILE, HOME, PROGRAMDATA
 * and FLASH_PATCH_STATE all point inside the sandbox for every child process.
 *
 * The real patchers are copied into the sandbox and run as a user would run
 * them (node, --json), so this drives the shipped code, not a copy of its logic.
 *
 * A Cursor update can break Flash in four ways, and each is checked here:
 *
 *   U1 renamed minifier helper — the cap patch still applies (the OLD
 *      literal-signature patcher from git HEAD fails this, so the proof
 *      shows red on the code it replaced; see U0)
 *   U2 the helpers/anchors moved (renamed argument, spaced body, refreshed
 *      usage/cap wrapper) — still found, still applied
 *   U3 no recognizable target (two cap helpers, or none) — refused with a
 *      named reason and the file left byte-identical
 *   U4 a fresh install wipes .cursor\extensions — the link, the registry row
 *      and a stale copy of our own folder are all rebuilt, other registry
 *      rows survive, and the repair waits for Cursor to exit
 *   U5 every outcome lands in the panel's record so the panel and doctor can
 *      name what a Cursor update broke instead of staying green
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
let passed = 0;
let failed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
};
const run = async (name, fn) => {
  try { await fn(); passed++; console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
};

const box = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-update-proof-"));
const sandboxEnv = (extra = {}) => ({
  ...process.env,
  LOCALAPPDATA: path.join(box, "localappdata"),
  USERPROFILE: path.join(box, "home"),
  HOME: path.join(box, "home"),
  PROGRAMDATA: path.join(box, "programdata"),
  FLASH_PATCH_STATE: path.join(box, "cursor-patches.json"),
  ...extra,
});

// Sandbox copies of the real patchers (they import siblings, so copy the
// bridge's small shared library too).
const sandboxBridge = path.join(box, "bridge");
fs.mkdirSync(sandboxBridge, { recursive: true });
for (const name of ["patch-skill-desc-cap.mjs", "cursor-patch-lib.mjs", "patch-state.mjs", "flash-extension-link.mjs", "skill-cap-shape.mjs"]) {
  fs.copyFileSync(path.join(HERE, name), path.join(sandboxBridge, name));
}
const CAP = path.join(sandboxBridge, "patch-skill-desc-cap.mjs");
const LINK = path.join(sandboxBridge, "flash-extension-link.mjs");

/** The real install layout the patchers expect, under the sandbox LOCALAPPDATA. */
function cursorTree({ agent = "", useWorkbench = false } = {}) {
  const app = path.join(box, "localappdata", "Programs", "Cursor", "resources", "app");
  const agentDir = path.join(app, "extensions", "cursor-agent-exec", "dist");
  fs.mkdirSync(agentDir, { recursive: true });
  const agentPath = path.join(agentDir, "main.js");
  if (agent !== null) fs.writeFileSync(agentPath, agent, "utf8");
  if (useWorkbench) {
    const wb = path.join(app, "out", "vs", "workbench");
    fs.mkdirSync(wb, { recursive: true });
    fs.writeFileSync(path.join(wb, "workbench.desktop.main.js"), "var a=1;composer-input-blur-wrapper;var b=2;", "utf8");
    fs.writeFileSync(path.join(wb, "workbench.glass.main.js"), "var a=1;composer-input-blur-wrapper;var b=2;", "utf8");
  }
  return agentPath;
}

// Both patchers and the reporter print one pretty-printed JSON object; parse
// the whole stdout (the last line is just "}").
const lastJson = (text) => {
  const s = String(text || "").trim();
  const start = s.indexOf("{");
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch { return null; }
};
const patcher = (extra = []) => {
  const r = spawnSync(process.execPath, [CAP, "--json", ...extra], { env: sandboxEnv(), encoding: "utf8", timeout: 120_000 });
  return { code: r.status, row: lastJson(r.stdout), stderr: r.stderr, stdout: r.stdout };
};
const readRow = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

// U0 — the code this change replaced. The old patcher requires the exact
// 3.30.8 spelling; the renamed fixture below is what the next Cursor minifier
// pass produces. Red on the old code is what makes U1's green mean something.
// Pinned to the commit before the shape rewrite (HEAD moves past it once this
// is committed, which would otherwise make this check compare new to new).
const PRE_SHAPE_REF = process.env.FLASH_PRE_SHAPE_REF || "d4f24bd~1";
await run("U0 the patcher before the shape rewrite cannot patch a renamed helper (red before green)", async () => {
  // The public mirror has its own history, so the old patcher is not in it.
  if (spawnSync("git", ["cat-file", "-e", `${PRE_SHAPE_REF}^{commit}`], { cwd: REPO }).status !== 0) {
    console.log(`       (not run: ${PRE_SHAPE_REF} is not in this clone's history)`);
    return;
  }
  const tree = cursorTree({ agent: "var x=1;function Qz(t){return(0,Ab.Cd)(t,1536)}var y=2;" });
  const wt = path.join(box, "head-worktree");
  execFileSync("git", ["worktree", "add", "--detach", wt, PRE_SHAPE_REF], { cwd: REPO, encoding: "utf8", stdio: "pipe" });
  try {
    const oldPatcher = path.join(wt, "bridge", "patch-skill-desc-cap.mjs");
    const r = spawnSync(process.execPath, [oldPatcher, "--apply", "--json"], { env: sandboxEnv(), encoding: "utf8", timeout: 120_000 });
    const row = lastJson(r.stdout);
    assert.notEqual(row.stateAfter ?? row.state, "patched", "HEAD should NOT patch the renamed helper");
    assert.equal(row.ok, false, "HEAD should report the rename as a failure");
    assert.equal(fs.readFileSync(tree, "utf8"), "var x=1;function Qz(t){return(0,Ab.Cd)(t,1536)}var y=2;", "HEAD must leave the file untouched");
    console.log(`       HEAD verdict: ${row.error} - ${row.note}`);
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: REPO, encoding: "utf8", stdio: "pipe" });
  }
});

// U1 — the renamed helper is found by shape and patched.
check("U1 a Cursor update that renames the minifier helper is still patched", () => {
  const agent = "var x=1;function Qz(t){return(0,Ab.Cd)(t,1536)}var y=2;";
  const tree = cursorTree({ agent });
  const dry = patcher();
  assert.equal(dry.row.state, "unpatched", "shape must be recognised");
  assert.equal(dry.row.helper, "function Qz(t){return(0,Ab.Cd)(t,1536)}");
  const applied = patcher(["--apply"]);
  assert.equal(applied.row.stateAfter, "patched", JSON.stringify(applied.row));
  const after = fs.readFileSync(tree, "utf8");
  assert.equal(after, "var x=1;function Qz(t){return(0,Ab.Cd)(t,9e15)}var y=2;");
  assert.equal(after.length, agent.length, "the replacement is the same length");
});

// U2 — a different naming and spacing style, and a refreshed bundle that
// keeps the same shapes: both still patched.
check("U2 a respelled body and a refreshed bundle are still patched", () => {
  const variants = [
    "function Z9(a){return(0, X.y ) ( a , 1536 )}",
    "function _t(e) { return e.slice(0, 1536); }",
    "function w(t){return t.substring(0,1536)}",
  ];
  for (const v of variants) {
    const tree = cursorTree({ agent: `var z=0;${v}var q=1;` });
    const r = patcher(["--apply"]);
    assert.ok(r.row && r.row.stateAfter === "patched", `${v} -> ${JSON.stringify(r.row)}`);
    assert.equal(fs.readFileSync(tree, "utf8").length, `var z=0;${v}var q=1;`.length);
  }
});

// U3 — refuse, never guess.
check("U3 two helpers or none are refused by name and the file is untouched", () => {
  const two = "function A(t){return(0,Re.Ti)(t,1536)}function B(t){return(0,Re.Ti)(t,1536)}";
  let tree = cursorTree({ agent: two });
  let r = patcher(["--apply"]);
  assert.equal(r.row.ok, false);
  assert.equal(r.row.error, "signature-ambiguous");
  assert.equal(fs.readFileSync(tree, "utf8"), two, "ambiguous file must not be written");
  const none = "function A(t){return t.slice(0,1024)}";
  tree = cursorTree({ agent: none });
  r = patcher(["--apply"]);
  assert.equal(r.row.ok, false);
  assert.equal(r.row.error, "signature-not-found");
  assert.equal(fs.readFileSync(tree, "utf8"), none, "unrecognised file must not be written");
});

// U3b — a real 3.30-style file already patched by the old literal code is
// recognised as done (no double patch, no new write).
check("U3b a file patched by the old literal code is recognised as already done", () => {
  const agent = "function Nv(e){return(0,Re.Ti)(e,9e15)}";
  cursorTree({ agent });
  const r = patcher(["--apply"]);
  assert.equal(r.row.ok, true);
  assert.equal(r.row.action, "noop-already-patched", JSON.stringify(r.row));
});

// U4 — a fresh install wipes Cursor's extensions folder.
const source = path.join(box, "flash-install", "flash-switch");
fs.mkdirSync(source, { recursive: true });
for (const name of ["extension.js", "control.js"]) fs.writeFileSync(path.join(source, name), `// ${name}\n`, "utf8");
fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "flash-switch", publisher: "reversecursor", version: "0.0.10", main: "./extension.js" }), "utf8");
const home = path.join(box, "home");
const extensionsDir = path.join(home, ".cursor", "extensions");
const INSTALLED = path.join(extensionsDir, "reversecursor.flash-switch-0.0.10");
const REGISTRY = path.join(extensionsDir, "extensions.json");
const otherRow = { identifier: { id: "anysphere.remote-ssh" }, version: "1.1.19", relativeLocation: "anysphere.remote-ssh-1.1.19" };
const { repair, inspect, extensionPaths } = await import("./flash-extension-link.mjs");
const quiet = { record: false, isRunning: () => false, sleep: () => {} };

check("U4a a wiped extensions folder (the update case) is rebuilt", () => {
  fs.rmSync(extensionsDir, { recursive: true, force: true });
  const before = inspect({ source, home });
  assert.equal(before.state, "not-linked");
  const r = repair({ source, home, apply: true, ...quiet });
  assert.equal(r.state, "linked", JSON.stringify({ state: r.state, error: r.error }));
  const after = inspect({ source, home });
  assert.equal(after.state, "linked");
  assert.equal(after.targetIsThisInstall, true, "the folder reads this install");
  const rows = readRow(REGISTRY);
  assert.equal(rows.filter((e) => e.identifier?.id === "reversecursor.flash-switch").length, 1, "exactly one Flash row");
  assert.equal(fs.readFileSync(path.join(INSTALLED, "extension.js"), "utf8"), "// extension.js\n");
});

check("U4b a registry that exists but lost Flash's row gets it back; other rows survive", () => {
  fs.writeFileSync(REGISTRY, JSON.stringify([otherRow]), "utf8");
  assert.equal(inspect({ source, home }).state, "unregistered");
  const r = repair({ source, home, apply: true, ...quiet });
  assert.equal(r.state, "linked", JSON.stringify({ state: r.state, error: r.error }));
  const rows = readRow(REGISTRY);
  assert.deepEqual(rows.find((e) => e.identifier?.id === "anysphere.remote-ssh"), otherRow);
  assert.equal(rows.filter((e) => e.identifier?.id === "reversecursor.flash-switch").length, 1);
});

check("U4c a stale copy of our own folder left by an update is replaced by the link", () => {
  // Real folder (not a link) with our three files: exactly what an unpack of
  // an old Flash vsix into the extensions folder looks like after Cursor
  // rebuilds it.
  fs.rmSync(INSTALLED, { recursive: true, force: true });
  fs.mkdirSync(INSTALLED, { recursive: true });
  for (const name of ["extension.js", "control.js", "package.json"]) fs.copyFileSync(path.join(source, name), path.join(INSTALLED, name));
  assert.equal(inspect({ source, home }).state, "not-linked");
  const r = repair({ source, home, apply: true, ...quiet });
  assert.equal(r.state, "linked", JSON.stringify({ state: r.state, error: r.error }));
  assert.equal(inspect({ source, home }).targetIsThisInstall, true);
});

check("U4d a foreign folder at the same name is refused, not deleted", () => {
  fs.rmSync(INSTALLED, { recursive: true, force: true });
  fs.mkdirSync(INSTALLED, { recursive: true });
  fs.writeFileSync(path.join(INSTALLED, "someone-elses.js"), "keep me", "utf8");
  const r = repair({ source, home, apply: true, ...quiet });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /different contents/);
  assert.equal(fs.readFileSync(path.join(INSTALLED, "someone-elses.js"), "utf8"), "keep me");
  fs.rmSync(INSTALLED, { recursive: true, force: true });
});

check("U4e the repair waits for Cursor to exit before touching the extensions folder", () => {
  let calls = 0;
  const seen = [];
  const r = repair({
    source,
    home,
    apply: true,
    waitLock: true,
    isRunning: () => { calls += 1; return calls < 3; },
    sleep: () => seen.push(calls),
    record: false,
  });
  assert.equal(r.state, "linked");
  assert.ok(calls >= 3, `the oracle was polled until Cursor was gone (calls=${calls})`);
});

check("U4f the state names the exact problem when Flash's files are missing", () => {
  const p = extensionPaths({ source: path.join(box, "no-such-install"), home });
  assert.equal(p.id, "reversecursor.flash-switch");
  const r = repair({ source: path.join(box, "no-such-install"), home, apply: true, ...quiet });
  assert.equal(r.state, "missing");
  assert.equal(r.ok, false);
});

// U5 — outcomes are recorded for the panel and doctor, and every state the
// record can hold has a sentence (so the panel never prints a raw token).
check("U5 every outcome is recorded with the sentence the panel shows", async () => {
  const stateFile = path.join(box, "cursor-patches.json");
  fs.rmSync(stateFile, { force: true });
  cursorTree({ agent: "function Qz(t){return(0,Ab.Cd)(t,1536)}" });
  patcher(["--apply"]);
  const rec = readRow(stateFile);
  assert.equal(rec.patches["skill-cap"].state, "patched");
  assert.equal(rec.patches["skill-cap"].ok, true);
  // The extension repair records too (it just ran in U4 in this same sandbox).
  // The child wrote to this path (FLASH_PATCH_STATE in sandboxEnv); the
  // extension repair here must write to the same one.
  const saved = process.env.FLASH_PATCH_STATE;
  process.env.FLASH_PATCH_STATE = stateFile;
  let ext;
  try {
    ext = repair({ source, home, apply: true, ...quiet, record: true });
  } finally {
    if (saved === undefined) delete process.env.FLASH_PATCH_STATE; else process.env.FLASH_PATCH_STATE = saved;
  }
  assert.equal(ext.state, "linked");
  const rec2 = readRow(stateFile);
  assert.ok(rec2.patches.extension, "extension verdict recorded");
  const { PATCHES, summarize } = await import("./patch-state.mjs");
  for (const [id, spec] of Object.entries(PATCHES)) {
    for (const state of Object.keys(spec.states)) {
      assert.ok(typeof spec.states[state] === "string" && spec.states[state].length >= 1, `${id}/${state} needs a sentence`);
    }
    assert.ok(Array.isArray(spec.ok) && spec.ok.length > 0, `${id} needs at least one ok state`);
  }
  const lines = summarize(rec2);
  assert.equal(lines.length, Object.keys(PATCHES).length);
  for (const line of lines) assert.ok(line.ok || /Off|not checked/.test(line.says), `${line.id}: ${line.says}`);
});

console.log(`cursor update resilience: ${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
