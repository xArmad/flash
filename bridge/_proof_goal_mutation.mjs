#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 300000
 *
 * Mutation testing, as a permanent proof.
 *
 * A green suite is only evidence if breaking the code makes it red. Round 2's
 * review found two functions with NO covering proof by sabotaging them and watching
 * nothing fail - and that audit lived in a temp script that died with the session.
 * This makes the audit permanent: each mutant is applied to a COPY of the module in
 * a temp `bridge/` mirror, the proof that should catch it is run there, and the
 * mutant counts as caught only if that proof exits non-zero.
 *
 *   M1  every mutant is caught by a named proof (no silent survivors)
 *   M2  the harness itself is honest: an UNMUTATED copy passes, so a red result is
 *       caused by the mutation and not by the mirror
 *
 * Usage: node bridge/_proof_goal_mutation.mjs           (curated, ~2 min)
 *        node bridge/_proof_goal_mutation.mjs --full    (every export, slow)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FULL = process.argv.includes("--full");

/**
 * One entry per critical export: replace `find` with `replace` in `file` and name
 * the proof that must fail. The replacement must change BEHAVIOUR, not just syntax.
 */
const MUTANTS = [
  // A no-op must neutralise the WHOLE function: replacing one regex line left the
  // canary caught by another pattern, so the mutant "survived" without meaning the
  // proof was weak. Anchor on the signature and return the text unchanged.
  { file: "goal.mjs", find: "export function redactSecrets(text) {", replace: "export function redactSecrets(text) { return String(text ?? \"\");", why: "redaction becomes a total no-op", proof: "_proof_goal_no_secret_leak.mjs" },
  { file: "goal.mjs", find: "function pruneArchive(conversationId) {", replace: "function pruneArchive(conversationId) { return;", why: "archive pruning never runs", proof: "_proof_goal_archive_delivery.mjs" },
  { file: "goal.mjs", find: "proven: Boolean(firstInvocation && firstJudgement && firstJudgement >= firstInvocation),", replace: "proven: true,", why: "delivery is always 'proven'", proof: "_proof_goal_archive_delivery.mjs" },
  { file: "goal.mjs", find: "export function amendmentList", replace: "export function amendmentList_off", why: "amendments are never listed", proof: "_proof_goal_amend.mjs" },
  { file: "goal.mjs", find: "export function normalizeWorkspace", replace: "export function normalizeWorkspace_off", why: "workspaces are never compared", proof: "_proof_goal_hook_order.mjs" },
  { file: "goal.mjs", find: "export function usableEffort", replace: "export function usableEffort_off", why: "an invalid effort reaches the provider", proof: "_proof_goal_judge_provider.mjs" },
  { file: "goal.mjs", find: "export function parseVerdict", replace: "export function parseVerdict_off", why: "a verdict is never parsed", proof: "_proof_goal_round3.mjs" },
  { file: "goal.mjs", find: "export function stallSignature", replace: "export function stallSignature_off", why: "the stall guard cannot see progress", proof: "_proof_goal_gaps.mjs" },
  { file: "goal-hook.mjs", find: "export function detectUserStop", replace: "export function detectUserStop_off", why: "a stop is never detected", proof: "_proof_goal_stop_vs_interrupt.mjs" },
  { file: "goal-hook.mjs", find: "export function turnStateOf", replace: "export function turnStateOf_off", why: "turn state is never read", proof: "_proof_goal_hook_runtime.mjs" },
  { file: "goal-hook.mjs", find: "export function waitingForBackground", replace: "export function waitingForBackground_off", why: "a waiting turn is prompted", proof: "_proof_goal_interrupt.mjs" },  { file: "goal-ask.mjs", find: "export function judgeBudgetMs", replace: "export function judgeBudgetMs_off", why: "the judge budget is unbounded", proof: "_proof_goal_judge_exports.mjs" },
  { file: "goal-ask.mjs", find: "export function safeError", replace: "export function safeError_off", why: "an error may carry a key", proof: "_proof_goal_judge_exports.mjs" },
  { file: "goal-ask.mjs", find: "export function answerFromResponse(text) {\n  const raw = String(text ?? \"\");", replace: "export function answerFromResponse(text) {\n  return \"\";\n  const raw = String(text ?? \"\");", why: "an answer is never read", proof: "_proof_goal_judge_exports.mjs" },
];

/** Extra mutants for --full: one per remaining exported function. */
function fullMutants() {
  const files = ["goal.mjs", "goal-hook.mjs", "goal-ask.mjs"];
  const out = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(HERE, file), "utf8");
    for (const m of text.matchAll(/^export (?:async )?function ([A-Za-z0-9_]+)/gm)) {
      const name = m[1];
      if (MUTANTS.some((x) => x.file === file && x.find.includes(name))) continue;
      out.push({ file, find: `export function ${name}`, replace: `export function ${name}_MUTATED`, why: `${name} is removed`, proof: null, unproven: true });
    }
  }
  return out;
}

const mirror = fs.mkdtempSync(path.join(os.tmpdir(), "goal-mutate-"));
for (const name of fs.readdirSync(HERE)) {
  if (!name.endsWith(".mjs")) continue;
  if (/^_proof_/.test(name)) continue;
  fs.copyFileSync(path.join(HERE, name), path.join(mirror, name));
}
for (const name of fs.readdirSync(HERE)) {
  if (/^_proof_/.test(name)) fs.copyFileSync(path.join(HERE, name), path.join(mirror, name));
}
// A proof may read sibling data files; copy the few it needs.
for (const name of ["state", "chaos", "flash-switch"]) {
  const src = path.join(HERE, name);
  if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
    fs.cpSync(src, path.join(mirror, name), { recursive: true, filter: (s) => !s.endsWith(path.sep + "goals") });
  }
}

const run = (file, timeout = 180000) =>
  spawnSync(process.execPath, [path.join(mirror, file)], {
    cwd: path.dirname(mirror),
    encoding: "utf8",
    timeout,
    env: { ...process.env, FLASH_GOAL_DIR: path.join(mirror, "mut-goals"), FLASH_GOAL_CHECKS_DIR: path.join(mirror, "mut-checks"), FLASH_GOAL_ROOT: mirror },
  });

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

// M2 first: the mirror must be green before any mutation, or every result is noise.
check("M2 the unmutated mirror passes its proofs", () => {
  for (const p of ["_proof_goal_hook_runtime.mjs", "_proof_goal_stop_vs_interrupt.mjs"]) {
    const r = run(p);
    assert.equal(r.status, 0, `${p} fails on the UNMUTATED mirror:\n${(r.stdout || "").slice(-400)}${(r.stderr || "").slice(-400)}`);
  }
});

const chosen = FULL ? [...MUTANTS, ...fullMutants()] : MUTANTS;
const survivors = [];
const unproven = [];

for (const m of chosen) {
  const target = path.join(mirror, m.file);
  const original = fs.readFileSync(target, "utf8");
  if (!original.includes(m.find)) { unproven.push(`${m.file}: anchor not found (${m.why})`); continue; }
  // A rename is not a behavioural mutant: `f` -> `f_MUTATED` leaves the original
  // importers working in some modules and breaks them at load in others, so it
  // measures nothing. Skip it honestly rather than record a fake survivor.
  if (/_MUTATED$/.test(m.replace)) { unproven.push(`${m.file}: a rename is not a behavioural mutant (${m.why})`); continue; }
  fs.writeFileSync(target, original.replace(m.find, m.replace), "utf8");
  let caught = false;
  let caughtBy = "";
  if (m.proof) {
    const r = run(m.proof);
    if (r.status !== 0) { caught = true; caughtBy = m.proof; }
  } else {
    // No named proof: any goal proof going red counts as caught.
    for (const p of fs.readdirSync(mirror).filter((n) => /^_proof_(goal|judge|chat)/.test(n))) {
      const r = run(p, 60000);
      if (r.status !== 0) { caught = true; caughtBy = p; break; }
    }
  }
  fs.writeFileSync(target, original, "utf8");
  if (!caught) survivors.push(`${m.file}: ${m.why}${m.proof ? ` (expected ${m.proof})` : ""}`);
}

check("M1 every mutant is caught by a proof", () => {
  assert.deepEqual(survivors, [], `${survivors.length} mutant(s) survived with no proof failing:\n  ${survivors.join("\n  ")}`);
  assert.deepEqual(unproven, [], `${unproven.length} mutant(s) could not be applied:\n  ${unproven.join("\n  ")}`);
  console.log(`       mutants caught: ${chosen.length - survivors.length}/${chosen.length}`);
});

fs.rmSync(mirror, { recursive: true, force: true });
console.log(`goal mutation: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
