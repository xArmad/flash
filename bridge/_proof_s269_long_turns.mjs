/**
 * @proof-kind offline
 * #270 - network fallback must work even when the local loop gate is on.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, inspect, revert } from "./patch-long-turns.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} - ${error?.message || error}`); process.exitCode = 1; }
};

// Text of Cursor 3.33.23, workbench.glass.main.js (the builder is shortened to the keys around the site).
const FIELD = "var F=[{no:25,name:\"max_steps\",kind:\"scalar\",T:13,opt:!0}];";
const BUILDER = "function pMi(t,e){return new W3t({generationUuid:t.generationUUID,canCreateCloudSubagents:t.canCreateCloudSubagents,localLoopGateEnabled:t.localLoopGateEnabled,startedAsNewProject:t.startedAsNewProject,firstProjectOnboarding:t.firstProjectOnboarding,harness:t.harness,...e?.releaseIdleRootStoreDisabled===!0?{releaseIdleRootStoreDisabled:!0}:{}})}";
const GUARD = "Ao=Is.findIndex(rp=>rp.bubbleId===Ss.bubbleId),na=Ao!==-1&&Is.slice(Ao+1).some(rp=>rp.type===Ui.AI)";
const BUNDLE = `${FIELD}${BUILDER}function h(Is,Ss,Ui){const ${GUARD};return na}\n`;
const PATCHED = apply(BUNDLE);

const build = (src, runOptions) => new Function("W3t", `${src};return pMi;`)(class { constructor(v) { Object.assign(this, v); } })(runOptions, {});
const ROW = { modelId: "2d8a5bfb585a2eb4", credentials: { case: undefined } };
const LOCAL = { generationUUID: "g", localLoopGateEnabled: true, requestedModel: ROW, harness: "x", startedAsNewProject: true };

// §269 shipped this exact injection. Even a gate-on turn can fall back to connect.
const legacy = BUNDLE.replace("startedAsNewProject:", "/*flash-no-step-limit*/...t.localLoopGateEnabled===!0&&t.requestedModel!==void 0&&t.requestedModel.credentials?.case===void 0?{maxSteps:2147483647}:{},/*/flash-no-step-limit*/startedAsNewProject:");
const network = options => {
  if (options.maxSteps !== undefined) throw new Error("Step limit not supported");
};
check("L1 migrate an already patched window before a gate-on network fallback", () => {
  assert.throws(() => network(build(legacy, LOCAL)), /Step limit not supported/);
  const migrated = apply(legacy.replace(GUARD, GUARD.replace("Ao!==-1&&", "/*flash-keep-long-chat*/")));
  network(build(migrated.src, LOCAL));
  assert.equal(migrated.src, PATCHED.src);
  assert.equal(revert(legacy).src, BUNDLE);
});
check("L2 preserve Cursor's options on every route", () => {
  for (const opts of [LOCAL, { ...LOCAL, localLoopGateEnabled: false }, { ...LOCAL, requestedModel: undefined },
    { ...LOCAL, requestedModel: { credentials: { case: "apiKeyCredentials" } } }]) {
    const options = build(PATCHED.src, opts);
    network(options);
    assert.deepEqual({ ...options }, { ...build(BUNDLE, opts) });
  }
});
const AI = 2, HUMAN = 1;
// Cursor's _buildLoadedConversationTail: from the last header back to the first bubble that is not loaded.
const loadedTail = (chat) => { const out = []; for (let i = chat.length - 1; i >= 0; i -= 1) { if (chat[i].loaded) out.push(chat[i]); else break; } return out.reverse(); };
const answered = (src, chat, message) => new Function(`${src};return h;`)()(loadedTail(chat), message, { AI });
const chatOf = (rows) => rows.map(([type, loaded], i) => ({ bubbleId: `b${i}`, type, loaded }));
const longTurn = chatOf([[HUMAN, false], ...Array.from({ length: 1525 }, (_, i) => [AI, i > 1400])]);

check("K1 unpatched: 1,525 answers and the message not loaded reads as 'no answer' (the chat was hidden)", () => {
  assert.equal(answered(BUNDLE, longTurn, longTurn[0]), false);
});
check("K2 patched: that chat is kept", () => {
  assert.equal(answered(PATCHED.src, longTurn, longTurn[0]), true);
});
check("K3 a message that really got no answer still goes back to the prompt box", () => {
  const first = chatOf([[HUMAN, true]]);
  const followUp = chatOf([[HUMAN, true], [AI, true], [HUMAN, true]]);
  const notLoaded = chatOf([[HUMAN, true], [AI, true], [HUMAN, false]]);
  for (const chat of [first, followUp, notLoaded]) assert.equal(answered(PATCHED.src, chat, chat.at(-1)), false);
});
check("K4 a short chat with an answer is kept, as before", () => {
  const chat = chatOf([[HUMAN, true], [AI, true]]);
  assert.equal(answered(BUNDLE, chat, chat[0]), true);
  assert.equal(answered(PATCHED.src, chat, chat[0]), true);
});

check("P1 apply is idempotent, and revert restores the exact bytes", () => {
  assert.equal(PATCHED.state, "patched");
  assert.equal(apply(PATCHED.src).changed, false);
  assert.equal(revert(PATCHED.src).src, BUNDLE);
});
check("P2 remove the old injection even if the chat guard changed", () => {
  assert.equal(apply(legacy.replace(GUARD, "")).src, BUNDLE.replace(GUARD, ""));
});
check("P3 preserve Cursor's own limits and skip ambiguous chat guards", () => {
  const own = BUNDLE.replace("harness:t.harness", "harness:t.harness,maxSteps:42");
  assert.equal(build(apply(own).src, LOCAL).maxSteps, 42);
  assert.equal(inspect(BUNDLE + BUNDLE).state, "mixed");
});

const box = fs.mkdtempSync(path.join(os.tmpdir(), "s269-"));
check("P4 the command patches, repeats as a no-op, reverts, and records each result", () => {
  const target = path.join(box, "workbench.glass.main.js");
  const state = path.join(box, "patches.json");
  fs.writeFileSync(target, BUNDLE);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [path.join(HERE, "patch-long-turns.mjs"), ...args, "--glass", "--json", "--target", target], { encoding: "utf8", env: { ...process.env, FLASH_PATCH_STATE: state } });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.equal(run().state, "unpatched");
  assert.equal(run("--apply").stateAfter, "patched");
  assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).patches["long-turns-glass"].ok, true);
  assert.equal(run("--apply").action, "noop");
  assert.equal(run("--revert").stateAfter, "unpatched");
  assert.equal(fs.readFileSync(target, "utf8"), BUNDLE);
});
fs.rmSync(box, { recursive: true, force: true });

check("P5 the extension re-applies it to both windows after a Cursor update", () => {
  const ext = fs.readFileSync(path.join(HERE, "flash-switch", "extension.js"), "utf8");
  assert.match(ext, /\{ script: "patch-long-turns\.mjs", args: \[\] \}/);
  assert.match(ext, /\{ script: "patch-long-turns\.mjs", args: \["--glass"\] \}/);
});

const WB = path.join((await import("./cursor-patch-lib.mjs")).cursorAppRoot(), "out", "vs", "workbench");
for (const file of ["workbench.desktop.main.js", "workbench.glass.main.js"]) {
  const p = path.join(WB, file);
  if (!fs.existsSync(p)) { console.log(`SKIP ${file}: not installed`); continue; }
  check(`C1 the installed ${file} has both sites once; its real builder and guard do the job`, () => {
    const r = apply(fs.readFileSync(p, "utf8"));
    assert.equal(r.state, "patched");
    assert.ok(!r.src.includes("/*flash-no-step-limit*/"));
    const { keepDone: [keep] } = inspect(r.src);
    const limit = /localLoopGateEnabled:([\w$]+)\.localLoopGateEnabled,startedAsNewProject:\1\.startedAsNewProject,/.exec(r.src);
    network(new Function(limit[1], `return {${limit[0]}};`)(LOCAL));
    const [, , list, , msg, found, , kind] = keep;
    assert.equal(new Function(list, msg, kind, `const ${keep[0]};return ${found};`)(loadedTail(longTurn), longTurn[0], { AI }), true);
  });
}

if (!process.exitCode) console.log(`all ${passed} checks passed`);
