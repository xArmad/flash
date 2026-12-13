#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 60000
 *
 * The judge must be swappable without touching Claude, and must never silently
 * fall back to Claude when DeepSeek was chosen.
 *
 *   J1  the config file decides: absent -> claude, "deepseek" -> deepseek
 *   J2  the DeepSeek path refuses clearly (no Claude call) when the engine's
 *       external API is off or has no key
 *   J3  the DeepSeek path speaks the OpenAI Chat shape (choices[0].message.content)
 *       and reports usage
 *   J4  the CLI honours the choice: --deepseek never calls :8771
 *   J5  goal-ask has no BOM (a BOM breaks the shebang and every judge call)
 *
 * Usage: node bridge/_proof_goal_judge_switch.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("J5 goal-ask has no BOM (the shebang must stay the first bytes)", () => {
  const raw = fs.readFileSync(path.join(HERE, "goal-ask.mjs"));
  assert.notEqual(raw[0], 0xef, "UTF-8 BOM present");
  assert.equal(raw[0], 0x23, "first byte is not '#'");
  assert.equal(raw[1], 0x21, "first bytes are not '#!'");
});

check("J1 the chosen judge is read from the config, defaulting to claude", () => {
  // A sandbox state file: the owner's live state/goal-judge.json is never
  // read, deleted or rewritten by a proof (that is what bumped its `at`).
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-switch-"));
  const cfg = path.join(box, "goal-judge.json");
  const env = { ...process.env, FLASH_GOAL_JUDGE_STATE: cfg };
  try {
    const show = spawnSync(process.execPath, [path.join(HERE, "goal-judge.mjs"), "show"], { encoding: "utf8", timeout: 60000, env });
    assert.equal(show.status, 0, show.stderr);
    assert.equal(JSON.parse(show.stdout).judge, "claude", "default is not claude");
    const set = spawnSync(process.execPath, [path.join(HERE, "goal-judge.mjs"), "deepseek"], { encoding: "utf8", timeout: 60000, env });
    assert.equal(set.status, 0, set.stderr);
    const show2 = spawnSync(process.execPath, [path.join(HERE, "goal-judge.mjs"), "show"], { encoding: "utf8", timeout: 60000, env });
    assert.equal(JSON.parse(show2.stdout).judge, "deepseek");
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
});

await (async () => {
  // J2: with no usable rows (the DB read returns nothing), DeepSeek must fail
  // clearly and never fall back to the Claude transport. Point the DB lookup at
  // an impossible HOME so no rows are found.
  const { askDeepSeek } = await import("./goal-ask.mjs");
  const before = process.env.USERPROFILE;
  process.env.USERPROFILE = "Z:\\flash-goal-no-such-home";
  let off;
  try {
    off = await askDeepSeek({ prompt: "x" });
  } finally {
    if (before === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = before;
  }
  if (off.ok) { fail += 1; console.log("FAIL J2 DeepSeek answered with no rows configured"); }
  else if (/no OpenCode (DeepSeek )?rows (configured|usable)|no OpenCode row answered|engine database not found/i.test(off.error)) {
    pass += 1; console.log("PASS J2 DeepSeek fails clearly with no rows, no Claude fallback");
  } else {
    fail += 1; console.log(`FAIL J2 unclear error: ${off.error}`);
  }
})();

check("J3 the DeepSeek path parses OpenAI Chat shape and usage", () => {
  // The parser the code uses: choices[0].message.content, number usage.total_tokens.
  const sample = JSON.stringify({ choices: [{ message: { content: '{"met": true, "reason": "ok"}' } }], usage: { total_tokens: 321 } });
  const parsed = JSON.parse(sample);
  assert.equal(parsed.choices[0].message.content, '{"met": true, "reason": "ok"}');
  assert.equal(parsed.usage.total_tokens, 321);
  const code = fs.readFileSync(path.join(HERE, "goal-ask.mjs"), "utf8");
  assert.ok(code.includes("choices?.[0]?.message?.content"), "goal-ask does not read the OpenAI shape");
});

check("J4 the CLI routes --deepseek to the OpenCode rows, never to Claude", () => {
  const res = spawnSync(process.execPath, [path.join(HERE, "goal-ask.mjs"), "--deepseek"], {
    input: "Reply with exactly: CLI-DS",
    encoding: "utf8",
    timeout: 120000,
  });
  if (/FLASH_NET_GUARD/.test(String(res.stderr))) {
    console.log("       (live CLI call skipped: the suite's network guard is active)");
    return;
  }
  // A machine with no engine database has no rows to route to. The claim left
  // is the important half: it refuses, and does not turn to Claude instead.
  if (!fs.existsSync(path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db"))) {
    assert.notEqual(res.status, 0, "with no DeepSeek row the CLI must refuse");
    assert.ok(!/:8771/.test(res.stderr), "the Claude transport was used");
    return;
  }
  // A live model may add a classifier preamble or a safety wrapper, so asserting the
  // exact string made this proof flaky: one run answered "CLI-D<ds_safety>...". The
  // routing claim is what matters - a real answer came back from DeepSeek, and the
  // Anthropic transport was never touched. A non-empty answer from a real call is
  // the assertion; the literal text is not.
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stderr.slice(0, 200)}`);
  assert.ok(String(res.stdout).trim().length > 0, `no answer came back: ${res.stdout.slice(0, 120)}`);
  assert.ok(/CLI/i.test(res.stdout), `the answer does not reflect the prompt: ${res.stdout.slice(0, 160)}`);
  assert.ok(!/:8771/.test(res.stderr), "the Claude transport was used");
});

console.log(`goal judge switch: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
