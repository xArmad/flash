/**
 * Offline proof for Flash self-update (bridge/flash-update.mjs) and the
 * release file set (bridge/release-files.mjs, release-build.mjs).
 *
 * @proof-kind offline
 *
 * Every side effect is a fake: a temp install folder, a fetch that serves a
 * manifest and files from memory, and a spawn that records which reload
 * script would have run. Nothing touches the live bridge or the network.
 *
 *   U1 a stale file is replaced, an untouched one is not downloaded
 *   U2 one bad hash changes NOTHING on disk (all-or-nothing)
 *   U3 a git checkout is never updated by releases
 *   U4 user state (logs, accounts, flash.on) is never touched; only a file the
 *      previous manifest shipped is removed when the new one drops it
 *   U5 the right idle-gated reload is chosen: host / supervisor / window / engine
 *   U6 no reload is started when Flash is off in this install
 *   U7 a manifest path that escapes bridge/ is refused
 *   U8 rollback restores the previous bytes
 *   U9 the shipped set holds no proof, probe or owner-only path, and has every live module
 *   U10 the extension's update command reports an applied update and offers the reload
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runUpdate, rollback, validManifest } from "./flash-update.mjs";
import { releaseFiles, stripComments } from "./release-files.mjs";
import { leakFindings } from "./release-build.mjs";
import { liveModuleNames } from "./hot-reload-modules.mjs";
import { REPO_ROOT } from "./release-files.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
let passed = 0;
let failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

function install(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flash-update-proof-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function release(version, files, extra = {}) {
  return { v: 1, version, tag: `v${version}`, files: Object.entries(files).map(([p, t]) => ({ path: p, sha256: sha(t) })), ...extra };
}

function fakeGithub(manifest, files, { corrupt = null, engine = null } = {}) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    let body;
    if (url === "manifest") body = JSON.stringify(manifest);
    else if (engine && url === manifest.engine?.url) body = engine;
    else {
      const rel = decodeURIComponent(url.replace(/^raw\/[^/]+\//, ""));
      body = files[rel];
      if (rel === corrupt) body = `${body}tampered`;
    }
    if (body === undefined) return { ok: false, status: 404 };
    const buf = Buffer.from(body);
    return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
  };
  return { fetchImpl, asked };
}

const spawned = [];
const spawnImpl = (script, args, env) => spawned.push({ script: path.basename(script), args, env });
const opts = (gh) => ({ fetchImpl: gh.fetchImpl, spawnImpl, manifestUrl: "manifest", rawBase: "raw" });
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const SUP = JSON.stringify({ files: ["flash-supervisor.mjs"] });

await check("U1 a stale file is replaced, an untouched one is not downloaded", async () => {
  const next = { "bridge/a.mjs": "new a", "bridge/b.mjs": "same b", "bridge/supervisor-code.json": SUP };
  const root = install({ "bridge/a.mjs": "old a", "bridge/b.mjs": "same b", "bridge/supervisor-code.json": SUP });
  const gh = fakeGithub(release("1.0.2", next), next);
  const r = await runUpdate({ root, apply: true, ...opts(gh) });
  assert.equal(r.applied, true);
  assert.equal(read(root, "bridge/a.mjs"), "new a");
  assert.deepEqual(gh.asked.filter((u) => u !== "manifest"), ["raw/v1.0.2/bridge/a.mjs"]);
  const again = await runUpdate({ root, apply: true, ...opts(gh) });
  assert.equal(again.upToDate, true);
});

await check("U2 one bad hash changes nothing on disk", async () => {
  const next = { "bridge/a.mjs": "new a", "bridge/b.mjs": "new b" };
  const root = install({ "bridge/a.mjs": "old a", "bridge/b.mjs": "old b" });
  const gh = fakeGithub(release("1.0.3", next), next, { corrupt: "bridge/b.mjs" });
  await assert.rejects(runUpdate({ root, apply: true, ...opts(gh) }), /hash mismatch/);
  assert.equal(read(root, "bridge/a.mjs"), "old a");
  assert.equal(read(root, "bridge/b.mjs"), "old b");
  assert.equal(fs.existsSync(path.join(root, "bridge", ".update.lock")), false, "lock released");
});

await check("U3 a git checkout is never updated by releases", async () => {
  const next = { "bridge/a.mjs": "new a" };
  const root = install({ "bridge/a.mjs": "mine", ".git/HEAD": "ref: refs/heads/main" });
  const gh = fakeGithub(release("1.0.4", next), next);
  const r = await runUpdate({ root, apply: true, ...opts(gh) });
  assert.match(r.skipped || "", /git checkout/);
  assert.equal(read(root, "bridge/a.mjs"), "mine");
  assert.equal(gh.asked.length, 0, "not even the manifest is fetched");
});

await check("U4 user state is never touched; only a previously shipped file is removed", async () => {
  const prev = release("1.0.0", { "bridge/a.mjs": "a", "bridge/gone.mjs": "g" });
  const next = { "bridge/a.mjs": "a2" };
  const root = install({
    "bridge/a.mjs": "a", "bridge/gone.mjs": "g", "bridge/flash-slot.log": "LOG",
    "bridge/claude-accounts/x/meta.json": "{secret}", "bridge/flash.on": "", "bridge/mine.mjs": "user file",
    "bridge/flash-release.json": JSON.stringify(prev),
  });
  const gh = fakeGithub(release("1.0.5", next), next);
  const r = await runUpdate({ root, apply: true, ...opts(gh), spawnImpl: () => {} });
  assert.deepEqual(r.removed, ["bridge/gone.mjs"]);
  assert.equal(fs.existsSync(path.join(root, "bridge/gone.mjs")), false);
  assert.equal(read(root, "bridge/flash-slot.log"), "LOG");
  assert.equal(read(root, "bridge/claude-accounts/x/meta.json"), "{secret}");
  assert.equal(read(root, "bridge/mine.mjs"), "user file");
  assert.equal(fs.existsSync(path.join(root, "bridge/flash.on")), true);
});

await check("U5 the right idle-gated reload is chosen", async () => {
  const cases = [
    [{ "bridge/claude-desktop.mjs": "x" }, ["_reload_slot_now.mjs"], false],
    [{ "bridge/flash-supervisor.mjs": "x" }, ["_reload_supervisor_now.mjs"], false],
    [{ "bridge/flash-switch/extension.js": "x" }, [], true],
  ];
  for (const [changed, scripts, window] of cases) {
    spawned.length = 0;
    const next = { ...changed, "bridge/supervisor-code.json": SUP };
    const root = install({ "bridge/supervisor-code.json": SUP, "bridge/flash.on": "" });
    const r = await runUpdate({ root, apply: true, ...opts(fakeGithub(release("1.1.0", next), next)) });
    assert.deepEqual(spawned.map((s) => s.script), scripts, JSON.stringify(changed));
    assert.equal(r.reloadWindow, window);
  }
  spawned.length = 0;
  const next = { "bridge/supervisor-code.json": SUP };
  const engine = "MZ engine bytes";
  const m = release("1.1.1", next, { engine: { sha256: sha(engine), url: "engine-url" } });
  const root = install({ "bridge/supervisor-code.json": SUP, "bridge/flash.on": "" });
  const r = await runUpdate({ root, apply: true, ...opts(fakeGithub(m, next, { engine })) });
  assert.equal(r.engine, true);
  assert.deepEqual(spawned.map((s) => [s.script, s.args.join(" ")]), [["_swap_engine_idle.mjs", "--approved"]]);
  assert.equal(fs.readFileSync(spawned[0].env.FLASH_ENGINE_SRC, "utf8"), engine, "the swap is handed the verified bytes");
});

await check("U6 no reload is started when Flash is off; the engine is replaced in place", async () => {
  spawned.length = 0;
  const next = { "bridge/claude-desktop.mjs": "x" };
  const engine = "MZ new engine";
  const m = release("1.2.0", next, { engine: { sha256: sha(engine), url: "engine-url" } });
  const root = install({ "bridge/claude-desktop.mjs": "old", "bridge/vendor/cursor-byok/cursor-byok-desktop.exe": "MZ old" });
  const r = await runUpdate({ root, apply: true, ...opts(fakeGithub(m, next, { engine })) });
  assert.equal(r.applied, true);
  assert.equal(spawned.length, 0);
  assert.equal(read(root, "bridge/vendor/cursor-byok/cursor-byok-desktop.exe"), engine);
});

await check("U6b a running (locked) engine exe with Flash off is handed to the idle swap, not a failed install", async () => {
  // Owner 2026-12-14, re-running the one-liner after closing Cursor:
  // "Update failed: EPERM: operation not permitted, rename
  //  '...cursor-byok-desktop.exe.flash-new' -> '...cursor-byok-desktop.exe'".
  // The engine keeps running after Cursor closes; Windows refuses to overwrite
  // a running exe. Hold the file open the way a running program does.
  spawned.length = 0;
  const next = { "bridge/claude-desktop.mjs": "x" };
  const engine = "MZ newer engine";
  const m = release("1.3.0", next, { engine: { sha256: sha(engine), url: "engine-url" } });
  const root = install({ "bridge/claude-desktop.mjs": "old", "bridge/vendor/cursor-byok/cursor-byok-desktop.exe": "MZ running" });
  const live = path.join(root, "bridge/vendor/cursor-byok/cursor-byok-desktop.exe");
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.resolve(to) === path.resolve(live)) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM" });
    return realRename(from, to);
  };
  let r;
  try { r = await runUpdate({ root, apply: true, reload: false, ...opts(fakeGithub(m, next, { engine })) }); }
  finally { fs.renameSync = realRename; }
  assert.equal(r.ok, true, `the install failed: ${r.error}`);
  assert.equal(r.applied, true);
  assert.deepEqual(spawned.map((s) => s.script), ["_swap_engine_idle.mjs"], "the locked engine is swapped when idle");
  assert.equal(fs.readFileSync(spawned[0].env.FLASH_ENGINE_SRC, "utf8"), engine, "the swap is handed the verified bytes");
  assert.equal(read(root, "bridge/vendor/cursor-byok/cursor-byok-desktop.exe"), "MZ running", "the running exe is left alone");
  assert.equal(fs.existsSync(`${live}.flash-new`), false, "no half-written temp is left beside the exe");
});

await check("U7 a manifest path that escapes bridge/ is refused", async () => {
  for (const bad of ["../evil.mjs", "bridge/../../evil.mjs", "C:/Windows/x.dll", "README.md"]) {
    assert.equal((() => { try { return validManifest({ v: 1, version: "1", tag: "v1", files: [{ path: bad, sha256: sha("x") }] }); } catch { return false; } })(), false, bad);
  }
  const root = install({});
  const m = { v: 1, version: "9", tag: "v9", files: [{ path: "bridge/../../escape.txt", sha256: sha("x") }] };
  await assert.rejects(runUpdate({ root, apply: true, ...opts(fakeGithub(m, {})) }));
  assert.equal(fs.existsSync(path.join(root, "..", "escape.txt")), false);
});

await check("U8 rollback restores the previous bytes", async () => {
  const next = { "bridge/a.mjs": "v2", "bridge/new.mjs": "added" };
  const root = install({ "bridge/a.mjs": "v1" });
  await runUpdate({ root, apply: true, ...opts(fakeGithub(release("2.0.0", next), next)) });
  assert.equal(read(root, "bridge/a.mjs"), "v2");
  const r = rollback(root);
  assert.equal(r.ok, true);
  assert.equal(read(root, "bridge/a.mjs"), "v1");
  assert.equal(fs.existsSync(path.join(root, "bridge/new.mjs")), false);
});

await check("U9 the shipped set holds no proof, probe or owner path, and every live module", async () => {
  const files = releaseFiles();
  const bad = files.filter((f) => /\/_(proof|probe|audit)/.test(f) || !f.startsWith("bridge/"));
  assert.deepEqual(bad, []);
  for (const name of liveModuleNames()) assert.ok(files.includes(`bridge/${name}`), `live module ${name} missing from the release`);
  for (const name of JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "bridge", "supervisor-code.json"), "utf8")).files) {
    assert.ok(files.includes(`bridge/${name}`), `supervisor file ${name} missing`);
  }
  for (const must of ["bridge/flash.ps1", "bridge/flash-update.mjs", "bridge/install.ps1", "bridge/flash-switch/extension.js", "bridge/_reload_slot_now.mjs", "bridge/_swap_engine_idle.mjs"]) {
    assert.ok(files.includes(must), `${must} missing`);
  }
  assert.deepEqual(leakFindings(REPO_ROOT, files), []);
  assert.equal(stripComments("a.mjs", '// "x.mjs"\nconst y = "z.mjs";'), '\nconst y = "z.mjs";');
});

await check("U11 the public mirror gate refuses a real credential and passes a labelled fixture", async () => {
  const { secretFindings } = await import("./flash-publish.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-mirror-proof-"));
  fs.writeFileSync(path.join(dir, "fixture.mjs"), 'const t = "sk-ant-oat-offline-proof-fake-token";');
  assert.deepEqual(secretFindings(dir), []);
  fs.mkdirSync(path.join(dir, "bridge"));
  fs.writeFileSync(path.join(dir, "bridge", "leak.mjs"), `const s = "GOCSPX-${"Q".repeat(28)}";`);
  assert.deepEqual(secretFindings(dir), ["bridge/leak.mjs google-oauth-secret"]);
});

await check("U12 Google sign-in without a client says how to add one; with one it is ready", async () => {
  const g = await import(`./google-accounts.mjs?u12=${Date.now()}`);
  assert.match(g.GOOGLE_CLIENT_MISSING, /google-client\.json/);
  assert.equal(typeof g.googleClientReady(), "boolean");
});

await check("U10 the extension's update command reports an applied update and offers the reload", async () => {
  const Module = await import("node:module");
  const require = Module.createRequire(import.meta.url);
  const vscodeStub = { window: {}, workspace: { getConfiguration: () => ({ get: () => "" }) }, commands: {}, StatusBarAlignment: {} };
  const orig = Module.default._load;
  Module.default._load = function (request, ...rest) { return request === "vscode" ? vscodeStub : orig.call(this, request, ...rest); };
  let ext;
  try { ext = require("./flash-switch/extension.js"); } finally { Module.default._load = orig; }
  const { updateNow } = ext._updateInternals;
  const shown = [];
  const ran = [];
  const ui = { showInformationMessage: async (m, ...b) => { shown.push(m); return b[0]; }, showWarningMessage: async (m) => { shown.push(`WARN ${m}`); } };
  await updateNow({ run: async () => ({ ok: true, applied: true, current: "1.0.7", started: ["host"], reloadWindow: true }), ui, executeCommand: async (id) => ran.push(id) });
  assert.match(shown[0], /updated to 1\.0\.7/);
  assert.deepEqual(ran, ["workbench.action.reloadWindow"]);
  shown.length = 0;
  await updateNow({ run: async () => ({ ok: true, upToDate: true, latest: "1.0.7" }), ui, executeCommand: async () => {} });
  assert.equal(shown.length, 0, "a silent check that finds nothing says nothing");
  await updateNow({ interactive: true, run: async () => ({ ok: false, error: "offline" }), ui });
  assert.match(shown[0], /WARN .*offline/);
});

await check("U13 a replacement that fails halfway puts every file back and keeps the older backup", async () => {
  const v1 = { "bridge/a.mjs": "a1", "bridge/b.mjs": "b1" };
  const v2 = { "bridge/a.mjs": "a2", "bridge/b.mjs": "b2" };
  const v3 = { "bridge/a.mjs": "a3", "bridge/added.mjs": "new", "bridge/b.mjs": "b3" };
  const root = install(v1);
  await runUpdate({ root, apply: true, ...opts(fakeGithub(release("3.0.1", v2), v2)) });
  const locked = path.join(root, "bridge", "b.mjs");
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.resolve(to) === path.resolve(locked)) throw Object.assign(new Error("EPERM: file in use"), { code: "EPERM" });
    return realRename(from, to);
  };
  try { await assert.rejects(runUpdate({ root, apply: true, ...opts(fakeGithub(release("3.0.2", v3), v3)) }), /EPERM/); }
  finally { fs.renameSync = realRename; }
  assert.deepEqual([read(root, "bridge/a.mjs"), read(root, "bridge/b.mjs")], ["a2", "b2"], "half of the new version stayed on disk");
  assert.equal(fs.existsSync(path.join(root, "bridge/added.mjs")), false, "a file only the failed version has stayed on disk");
  assert.equal((await rollback(root)).ok, true, "the failed update destroyed the way back");
  assert.deepEqual([read(root, "bridge/a.mjs"), read(root, "bridge/b.mjs")], ["a1", "b1"]);
});

await check("U14 both reloads start when both parts changed, and one that never landed is started again", async () => {
  const scripts = () => spawned.splice(0).map((s) => s.script);
  const next = { "bridge/flash-supervisor.mjs": "x", "bridge/claude-desktop.mjs": "x", "bridge/supervisor-code.json": SUP };
  const root = install({ "bridge/supervisor-code.json": SUP, "bridge/flash.on": "" });
  const gh = fakeGithub(release("3.1.0", next), next);
  scripts();
  await runUpdate({ root, apply: true, ...opts(gh) });
  assert.deepEqual(scripts(), ["_reload_supervisor_now.mjs", "_reload_slot_now.mjs"]);
  const later = await runUpdate({ root, apply: true, ...opts(gh), staleReloads: async () => ({ supervisor: false, host: true }) });
  assert.equal(later.upToDate, true);
  assert.deepEqual(scripts(), ["_reload_slot_now.mjs"], "the host still runs the old code and nothing reloads it");
  await runUpdate({ root, apply: true, ...opts(gh), staleReloads: async () => ({ supervisor: false, host: false }) });
  assert.deepEqual(scripts(), []);
});

await check("U16 an update refreshes /goal, /judge and /self-review, and one that cannot be written never fails it", async () => {
  const judge = 'import fs from "node:fs"; export function installJudgeCommand({ root }) { fs.writeFileSync(root + "/judge.txt", "new text"); }';
  const goal = 'export function installGoalCommand() { throw new Error("no write access"); }';
  const review = 'import fs from "node:fs"; export function installSelfReviewCommand({ root }) { fs.writeFileSync(root + "/review.txt", "new text"); }';
  const next = { "bridge/a.mjs": "new", "bridge/_install_judge_command.mjs": judge, "bridge/_install_goal_command.mjs": goal, "bridge/_install_self_review_command.mjs": review };
  const root = install({ "bridge/a.mjs": "old" });
  const gh = fakeGithub(release("1.0.2", next), next);
  await runUpdate({ root, ...opts(gh) });
  assert.equal(fs.existsSync(path.join(root, "judge.txt")), false, "a check alone wrote a command");
  assert.equal((await runUpdate({ root, apply: true, ...opts(gh) })).applied, true);
  assert.equal(read(root, "judge.txt"), "new text");
  assert.equal(read(root, "review.txt"), "new text");
  fs.rmSync(path.join(root, "judge.txt"));
  assert.equal((await runUpdate({ root, apply: true, ...opts(gh) })).upToDate, true);
  assert.equal(read(root, "judge.txt"), "new text", "an install the old updater brought up to date never gets the text");
});

await check("U15 rollback restores the engine too, and the version it left is not installed again", async () => {
  const EXE = "bridge/vendor/cursor-byok/cursor-byok-desktop.exe";
  const build = (version, text, engine) => {
    const files = { "bridge/a.mjs": text };
    return fakeGithub(release(version, files, { engine: { sha256: sha(engine), url: `engine-${version}` } }), files, { engine });
  };
  const root = install({ "bridge/a.mjs": "v1", [EXE]: "MZ one" });
  const bad = build("4.0.0", "v2", "MZ two");
  await runUpdate({ root, apply: true, ...opts(bad) });
  assert.deepEqual([read(root, "bridge/a.mjs"), read(root, EXE)], ["v2", "MZ two"]);
  await rollback(root);
  assert.deepEqual([read(root, "bridge/a.mjs"), read(root, EXE)], ["v1", "MZ one"]);
  const again = await runUpdate({ root, apply: true, ...opts(bad) });
  assert.deepEqual([read(root, "bridge/a.mjs"), read(root, EXE)], ["v1", "MZ one"], "the next check put the bad version back");
  assert.match(again.skipped || "", /rolled back/);
  const fixed = await runUpdate({ root, apply: true, ...opts(build("4.0.1", "v3", "MZ three")) });
  assert.equal(fixed.applied, true, "a newer version must still install");
  assert.deepEqual([read(root, "bridge/a.mjs"), read(root, EXE)], ["v3", "MZ three"]);
});

console.log(`flash update: ${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
