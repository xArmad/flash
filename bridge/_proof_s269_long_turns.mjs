/**
 * @proof-kind offline
 * #269 - a turn is not stopped at 512 steps, and a long chat that fails is kept
 *
 * Runs Cursor's own code, before and after bridge/patch-long-turns.mjs: the
 * window's turn-options builder, the agent loop's cap, the loaded-tail reader
 * and the "did the AI answer" guard. L1 and K1 show the two faults on the
 * unpatched text. The last checks read the installed bundles and the agent loop
 * Cursor downloaded; nothing is written there.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { NO_LIMIT, apply, inspect, revert } from "./patch-long-turns.mjs";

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

// The agent loop's cap, from the harness Cursor runs (generation 9c8db305ac44).
const loopCap = (clientMax) => {
  const I = clientMax, M = undefined ?? 512;
  const config = { maxSteps: M, ...I === void 0 ? {} : { clientMaxSteps: I }, ...I !== void 0 && I > M ? { maxSteps: I } : {} };
  return Math.min(config.maxSteps, config.clientMaxSteps ?? Number.POSITIVE_INFINITY);
};

check("L1 unpatched: the window sends no limit, so the loop stops at 512 (the fault seen live)", () => {
  assert.equal(build(BUNDLE, LOCAL).maxSteps, undefined);
  assert.equal(loopCap(build(BUNDLE, LOCAL).maxSteps), 512);
});
check("L2 patched: a local turn carries the limit, and the loop's cap is that number", () => {
  assert.equal(build(PATCHED.src, LOCAL).maxSteps, NO_LIMIT);
  assert.equal(loopCap(build(PATCHED.src, LOCAL).maxSteps), NO_LIMIT);
});
check("L3 the number fits the uint32 field and is finite, as the loop demands", () => {
  assert.ok(Number.isInteger(NO_LIMIT) && NO_LIMIT > 0 && NO_LIMIT < 2 ** 32);
});
check("L4 a turn that goes to Cursor's backend carries none (that client refuses a limit)", () => {
  assert.ok(!("maxSteps" in build(PATCHED.src, { ...LOCAL, localLoopGateEnabled: false })), "gate off");
  assert.ok(!("maxSteps" in build(PATCHED.src, { ...LOCAL, localLoopGateEnabled: undefined })), "gate unknown");
  assert.ok(!("maxSteps" in build(PATCHED.src, { ...LOCAL, requestedModel: { modelId: "m", credentials: { case: "apiKeyCredentials" } } })), "own API key");
  assert.ok(!("maxSteps" in build(PATCHED.src, { ...LOCAL, requestedModel: undefined })), "key not visible here");
});
check("L5 every other option is unchanged", () => {
  const { maxSteps, ...rest } = build(PATCHED.src, LOCAL);
  assert.deepEqual({ ...rest }, { ...build(BUNDLE, LOCAL) });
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
check("P2 a build that changed one site still gets the other, and says which is off", () => {
  const noGuard = apply(BUNDLE.replace("Ao!==-1&&", "Ao>-1&&"));
  assert.deepEqual([noGuard.state, noGuard.limit, noGuard.keep], ["limit-only", "patched", "unknown"]);
  const noLimit = apply(BUNDLE.replace("startedAsNewProject:t.", "started:t."));
  assert.deepEqual([noLimit.state, noLimit.limit, noLimit.keep], ["keep-only", "unknown", "patched"]);
});
check("P3 the limit is not touched when the field is gone, Cursor sets its own, or the code is there twice", () => {
  assert.equal(apply(BUNDLE.replace(FIELD, "")).reason, "max-steps-field-missing");
  assert.equal(apply(BUNDLE.replace("harness:t.harness", "harness:t.harness,maxSteps:t.maxSteps")).reason, "cursor-sets-its-own-limit");
  assert.equal(inspect(BUNDLE + BUILDER).limit, "mixed");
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
    assert.equal(r.state, "patched", `${r.limit}/${r.keep} ${r.reason || ""}`);
    const { limitDone: [limit], keepDone: [keep] } = inspect(r.src);
    const options = new Function(limit[1], `return {${limit[0]}};`)(LOCAL);
    assert.equal(options.maxSteps, NO_LIMIT);
    const [, , list, , msg, found, , kind] = keep;
    assert.equal(new Function(list, msg, kind, `const ${keep[0]};return ${found};`)(loadedTail(longTurn), longTurn[0], { AI }), true);
  });
}

const versions = path.join(process.env.APPDATA || "", "Cursor", "agent-harness", "versions");
const loops = fs.existsSync(versions) ? fs.readdirSync(versions).map((v) => path.join(versions, v, "agent-harness.cjs")).filter((f) => fs.existsSync(f)) : [];
if (!loops.length) console.log("SKIP the downloaded agent loop: none on this machine");
for (const file of loops) {
  check(`C2 agent loop ${path.basename(path.dirname(file)).slice(0, 12)} raises its cap to the number it is sent`, () => {
    const src = fs.readFileSync(file, "utf8");
    const raise = /([\w$]+)=[\w$]+\.runOptions\.maxSteps,([\w$]+)=[\w$]+\.maxSteps\?\?512,/.exec(src);
    assert.ok(raise, "the cap's rule is not where it was");
    const [, sent, cap] = raise;
    const rule = `...${sent}===void 0?{}:{clientMaxSteps:${sent}},...${sent}!==void 0&&${sent}>${cap}?{maxSteps:${sent}}:{}`;
    assert.ok(src.includes(rule), "the loop no longer raises its cap");
    const config = new Function(sent, cap, `return {maxSteps:${cap},${rule}};`);
    const bound = (v) => { const c = config(v, 512); return Math.min(c.maxSteps, c.clientMaxSteps ?? Number.POSITIVE_INFINITY); };
    assert.equal(bound(undefined), 512);
    assert.equal(bound(NO_LIMIT), NO_LIMIT);
  });
}

if (!process.exitCode) console.log(`all ${passed} checks passed`);
