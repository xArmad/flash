#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * "/goal works here but /judge only elsewhere" was caused by the user-level
 * /goal file being missing, and the installer would have written a stub that
 * hardcoded `node bridge/goal.mjs` (wrong in every other repo). The fix must be
 * proven, not assumed:
 *
 *   F1  installing writes BOTH the user-level and workspace goal.md
 *   F2  the user-level text is the full command, not the old `/goal $ARGUMENTS` stub
 *   F3  every command path resolves <flash> portably (FLASH_ROOT, workspace, Documents)
 *   F4  no bare `node bridge/goal.mjs` remains, which only works in this repo
 *   F5  a second install changes nothing (idempotent, so the two copies cannot drift)
 *   F6  /goal and /judge both land at user level together
 *   F7  the two copies are byte-identical after an install
 *   F8  the text has no over-escaped backtick or doubled path separator
 *   F9  the command always uses the `pending` name (a typed name is never adopted)
 *   F10 every verb it tells the agent to run exists on the CLI
 *   F11 the argument rule forbids double quotes (PowerShell strips them)
 *
 * Uses a sandbox home and root: the owner's real command files are untouched.
 *
 * Usage: node bridge/_proof_goal_command_portable.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installGoalCommand } from "./_install_goal_command.mjs";
import { installJudgeCommand } from "./_install_judge_command.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const home = fs.mkdtempSync(path.join(os.tmpdir(), "cmd-home-"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cmd-root-"));
const userGoal = path.join(home, ".cursor", "commands", "goal.md");
const wsGoal = path.join(root, ".cursor", "commands", "goal.md");

check("F1 installing writes both the user-level and workspace goal.md", () => {
  installGoalCommand({ root, home });
  assert.ok(fs.existsSync(userGoal), `missing ${userGoal}`);
  assert.ok(fs.existsSync(wsGoal), `missing ${wsGoal}`);
});

check("F2 the user-level text is the full command, not the old stub", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.ok(!/^\/goal \$ARGUMENTS\s*$/m.test(text), "it is still the stub");
  for (const must of ["set-any pending", "evidence pending", "Goal active", "FLASH_ROOT"]) {
    assert.ok(text.includes(must), `missing: ${must}`);
  }
  assert.ok(text.length > 1500, `suspiciously short: ${text.length} chars`);
});

check("F3 command paths resolve <flash> portably", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.match(text, /FLASH_ROOT/);
  assert.match(text, /Documents\\\\reversecursor|Documents\\reversecursor/);
  // Only the invocations count: lines whose command is `node ... goal.mjs`. Prose
  // that happens to mention the file name is not a command and must not be judged.
  const calls = text.split("\n").filter((l) => /node\s+"[^"]*goal\.mjs"/.test(l));
  assert.ok(calls.length >= 4, `expected several invocations, found ${calls.length}`);
  for (const line of calls) {
    if (!line.includes("<flash>")) throw new Error(`a call does not use <flash>: ${line.trim()}`);
  }
});

check("F4 no bare 'node bridge/goal.mjs' remains", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.ok(!/node bridge\/goal\.mjs/.test(text), "a repo-relative path survived");
});

check("F5 a second install changes nothing (no drift)", () => {
  const before = fs.readFileSync(userGoal, "utf8");
  const again = installGoalCommand({ root, home });
  assert.deepEqual(again.written, [], `rewrote: ${JSON.stringify(again.written)}`);
  assert.equal(fs.readFileSync(userGoal, "utf8"), before);
});

check("F6 /goal and /judge both land at user level", () => {
  installJudgeCommand({ root, home });
  const files = fs.readdirSync(path.join(home, ".cursor", "commands")).sort();
  assert.deepEqual(files, ["goal.md", "judge.md"], files.join(","));
});

check("F7 the two copies are byte-identical after an install", () => {
  installGoalCommand({ root, home });
  assert.equal(fs.readFileSync(wsGoal, "utf8"), fs.readFileSync(userGoal, "utf8"));
});

// The installer is a JS template literal, so a doubled escape reaches the agent
// as doubled text. Both were live: `\`` in judge.md and `\\Documents\\` in both.
check("F8 the text carries no over-escaped backtick or doubled path separator", () => {
  for (const file of [userGoal, path.join(home, ".cursor", "commands", "judge.md")]) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/\\`/.test(text), `${path.basename(file)}: a backtick is escaped with a backslash`);
    assert.ok(!/%USERPROFILE%\\\\/.test(text), `${path.basename(file)}: a Windows separator is doubled`);
  }
});

// A goal under a hand-typed name is never adopted by the hook (linkBoundGoal
// adopts placeholders and the chat's own id only), so step 7 used to tell the
// agent to create a goal that no turn ever follows.
// F9 and F11 read the SOURCE template (the string literal is code), not the
// installed copy. A JS template escapes a backtick as \\` , so the raw source and the
// text the agent sees differ by that one escape. Compare the RENDERED text, which is
// what the agent reads, otherwise a correct rule looks missing.
function commandSource(file) {
  const src = fs.readFileSync(path.join(HERE, file), "utf8");
  const start = src.indexOf("const CONTENT = `");
  const end = src.indexOf("\n`;", start);
  if (start < 0 || end < 0) throw new Error(`no CONTENT template in ${file}`);
  const raw = src.slice(start, end);
  return raw
    .replace(/\\`/g, "`")
    .replace(/\\\\/g, "\\")
    .replace(/\\\$/g, "$");
}

check("F9 the command tells the agent to always use the `pending` name", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  assert.ok(!/instead of `pending`, keep using/.test(text), "it still offers a hand-named goal, which the hook never adopts");
  assert.match(text, /Always use the name `pending`/);
});

check("F10 every verb the path is told to run exists on the CLI it names", () => {
  const text = fs.readFileSync(userGoal, "utf8");
  const verbs = [...text.matchAll(/node "<flash>\/bridge\/(goal|goal-judge)\.mjs" ([a-z-]+)/g)].map((m) => m[2]);
  assert.ok(verbs.includes("set-any") && verbs.includes("evidence"), `no invocation found: ${verbs.join(",")}`);
  for (const verb of new Set(verbs)) {
    // Behavioral, not a source regex: the CLI must not answer "unknown command".
    const r = spawnSync(process.execPath, [path.join(HERE, "goal.mjs"), verb], {
      encoding: "utf8",
      env: { ...process.env, FLASH_GOAL_DIR: path.join(home, "verb-probe"), CURSOR_CONVERSATION_ID: "" },
    });
    assert.ok(!/unknown command/.test(`${r.stdout}${r.stderr}`), `goal.mjs does not know "${verb}"`);
  }
});

check("F11 the argument rule forbids double quotes, which PowerShell strips", () => {
  const text = commandSource("_install_goal_command.mjs");
  assert.match(text, /SINGLE quotes/, "no rule about quoting an action or condition with single quotes");
});

fs.rmSync(home, { recursive: true, force: true });
check("F9 both commands look where install.ps1 puts Flash, and it installs both", () => {
  installGoalCommand({ root, home });
  installJudgeCommand({ root, home });
  for (const name of ["goal", "judge"]) {
    const text = fs.readFileSync(path.join(home, ".cursor", "commands", name + ".md"), "utf8");
    assert.ok(text.includes("%LOCALAPPDATA%\\Flash"), "/" + name + " never looks in the installed folder");
  }
  const installer = fs.readFileSync(path.join(HERE, "install.ps1"), "utf8");
  for (const file of ["_install_goal_command.mjs", "_install_judge_command.mjs"]) assert.ok(installer.includes(file), "install.ps1 never runs " + file);
});

fs.rmSync(root, { recursive: true, force: true });

console.log(`goal command portable: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
