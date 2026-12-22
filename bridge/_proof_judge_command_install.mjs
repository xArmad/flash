#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * `/judge` must behave like `/goal`: available from ANY workspace, installed at
 * user level, idempotent, and removable. It must also carry the facts the agent
 * needs (where the file is, what each verb does, that effort is DeepSeek-only).
 *
 *   V1  the user-level file lands in <home>/.cursor/commands/judge.md
 *   V2  a second install reports "unchanged", never rewrites
 *   V3  --remove deletes only the user-level copy
 *   V4  the command names every verb and the settings file
 *   V5  the command says effort is DeepSeek-only and lists low/high/max
 *   V6  the front matter is one Cursor loads (name, description, argument-hint)
 *   V7  the workspace copy exists too, so this repo works without the user file
 *   V8  no backtick is escaped with a backslash
 *   V9  the fallback path uses single Windows separators
 *
 * Usage: node bridge/_proof_judge_command_install.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installJudgeCommand, removeUserJudgeCommand } from "./_install_judge_command.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

// Always a sandbox home AND a sandbox root: the owner's real files are untouchable.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "judge-cmd-home-"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-cmd-root-"));
const userFile = path.join(home, ".cursor", "commands", "judge.md");
const wsFile = path.join(root, ".cursor", "commands", "judge.md");

let first;
check("V1 the user-level file lands in <home>/.cursor/commands/judge.md", () => {
  first = installJudgeCommand({ root, home });
  assert.ok(fs.existsSync(userFile), `missing ${userFile}`);
  assert.ok(first.written.includes(userFile), JSON.stringify(first));
});

check("V2 a second install reports unchanged and does not rewrite", () => {
  const before = fs.readFileSync(userFile, "utf8");
  const second = installJudgeCommand({ root, home });
  assert.deepEqual(second.written, [], `rewrote: ${JSON.stringify(second.written)}`);
  assert.ok(second.unchanged.includes(userFile), JSON.stringify(second));
  assert.equal(fs.readFileSync(userFile, "utf8"), before);
});

check("V4 the command names every verb and the settings file", () => {
  const text = fs.readFileSync(userFile, "utf8");
  for (const verb of ["deepseek", "claude", "effort low", "effort high", "effort max", "model <id>", "status", "test", "goal-judge.json"]) {
    assert.ok(text.includes(verb), `missing: ${verb}`);
  }
});

check("V5 effort is for DeepSeek and Qwen only and lists both scales", () => {
  const text = fs.readFileSync(userFile, "utf8");
  assert.match(text, /Effort applies to\s+DeepSeek and Qwen only/i);
  assert.match(text, /low, high,\s+and max/);
  assert.match(text, /low, high, and xhigh/);
  assert.ok(!/effort medium/.test(text), "medium is offered but neither row accepts it");
});

check("V6 the front matter is one Cursor loads", () => {
  const text = fs.readFileSync(userFile, "utf8");
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fm, "no front matter");
  for (const key of ["name:", "description:", "argument-hint:"]) assert.ok(fm[1].includes(key), `missing ${key}`);
  assert.match(fm[1], /name:\s*judge/);
});

check("V7 the workspace copy exists for this repo", () => {
  assert.ok(fs.existsSync(wsFile), `missing ${wsFile}`);
});

// The installer is a JS template literal; `\\\`` reached the agent as `\``.
check("V8 no backtick is escaped with a backslash", () => {
  const text = fs.readFileSync(userFile, "utf8");
  const escaped = (text.match(/\\`/g) || []).length;
  assert.equal(escaped, 0, `${escaped} escaped backtick(s) in the command text`);
});

check("V9 the fallback path uses single Windows separators", () => {
  const text = fs.readFileSync(userFile, "utf8");
  assert.ok(text.includes("%USERPROFILE%\\Documents\\reversecursor"), "the fallback path is not %USERPROFILE%\\Documents\\reversecursor");
  assert.ok(!/%USERPROFILE%\\\\/.test(text), "a separator is doubled");
});

check("V3 --remove deletes only the user-level copy", () => {
  const out = removeUserJudgeCommand({ home });
  assert.ok(out.removed && out.removed === userFile, JSON.stringify(out));
  assert.equal(fs.existsSync(userFile), false, "the user copy survived");
  assert.equal(fs.existsSync(wsFile), true, "it deleted the workspace copy too");
});

// Leave nothing behind.
fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(root, { recursive: true, force: true });

// And the real install for this machine, reported rather than assumed.
const live = installJudgeCommand();
console.log("installed:", JSON.stringify(live));

console.log(`judge command install: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
