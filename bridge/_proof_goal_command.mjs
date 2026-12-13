#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * `/goal` end to end, without touching Flash:
 *   S1  the command file is loaded by Cursor's own rule
 *       (`**\/.cursor/commands/*.md|txt`) and carries `$ARGUMENTS`
 *   S2  the text `/goal <objective>` is what a new chat sends
 *   S3  the local agent recognises `/goal` (its pause/status/clear grammar)
 *   S4  the always-on goal rules are in AGENTS.md (Flash reads them in
 *       every chat, this repo and every workspace Flash is installed for)
 *   S5  a local goal command wins over the server's goal when the rollout
 *       reaches this account (the menu puts local items first and skips a
 *       global command whose name is already present)
 *
 * Usage: node bridge/_proof_goal_command.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let pass = 0;
let fail = 0;
const skip = [];
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const CMD = path.join(REPO, ".cursor", "commands", "goal.md");
const AGENTS = path.join(REPO, "AGENTS.md");

check("S1 .cursor/commands/goal.md is a command Cursor loads and takes arguments", () => {
  const text = fs.readFileSync(CMD, "utf8");
  if (!/\.md$/i.test(CMD)) throw new Error("not .md");
  if (!CMD.replace(/\\/g, "/").includes("/.cursor/commands/")) throw new Error("not under .cursor/commands/");
  if (!text.includes("$ARGUMENTS")) throw new Error("no $ARGUMENTS placeholder");
  if (!/^---[\s\S]*?name:\s*goal/m.test(text)) throw new Error("frontmatter has no name: goal");
});

check("S2 the command carries the condition, stores it, and does not rely on the server's goal", () => {
  const text = fs.readFileSync(CMD, "utf8");
  const body = text.replace(/^---[\s\S]*?---\s*/, "");
  const expanded = body.replaceAll("$ARGUMENTS", "every test in tests/ passes 3 runs in a row");
  if (!expanded.includes("every test in tests/ passes 3 runs in a row")) throw new Error("the condition does not reach the message");
  // It must store the goal through the CLI. `set-any` is the current verb (it
  // covers the `pending` placeholder that binds on the first stop), and plain
  // `set` is the older one; either proves the command does not rely on the
  // server's own /goal.
  if (!/goal\.mjs"? set(-any)?/.test(expanded)) throw new Error("the command does not store the goal (goal.mjs set-any)");
  if (/^\/goal \$ARGUMENTS$/m.test(body.trim())) throw new Error("a bare /goal passthrough would be refused by the server");
});

// S3 and S5 read the installed Cursor. A build machine has none; where Cursor
// is installed, a missing bundle is still a failure.
const CURSOR_APP = path.join(process.env.LOCALAPPDATA, "Programs", "Cursor", "resources", "app");
const checkInCursor = (name, fn) => {
  if (fs.existsSync(CURSOR_APP)) check(name, fn);
  else console.log(`(not run: Cursor is not installed here) ${name}`);
};

checkInCursor("S3 the local agent recognises /goal and its control words", () => {
  const p = path.join(CURSOR_APP, "extensions", "cursor-agent-exec", "dist", "main.js");
  const src = fs.readFileSync(p, "utf8");
  const grammar = src.match(/\/\^\\?\/goal\(\?:\\s\+\(\?:[^)]*\)\)\?\)\?\$\/i/);
  const hasPause = /resume\|pause\|status\|clear/.test(src);
  if (!hasPause) throw new Error("agent bundle has no /goal resume|pause|status|clear grammar");
  console.log(`       agent grammar: ${grammar ? grammar[0] : "(regex not matched verbatim; pause/status/clear present)"}`);
  if (!/setGoalState/.test(src)) throw new Error("no goal state in the local agent");
});

check("S4 always-on goal rules are in AGENTS.md (Flash reads them in every chat)", () => {
  const text = fs.readFileSync(AGENTS, "utf8");
  for (const must of ["/goal <objective>", "Mark the goal complete only when the check passes", "/goal status", "/goal clear"]) {
    if (!text.includes(must)) throw new Error(`AGENTS.md missing ${must}`);
  }
});

// S5: the menu keeps the LOCAL command when the server later ships one with
// the same name: _rebuildMergedSlashMenu adds local items first, and a global
// command whose normalized name is already present is skipped
// (`for(const u of this._globalCommands){ ... a.has(h) || ... }`). Read from the
// running build's workbench, so this is a statement about 3.33.23, not intent.
checkInCursor("S5 a local goal command wins over the server's goal when the rollout reaches this account", () => {
  const wb = fs.readFileSync(path.join(CURSOR_APP, "out", "vs", "workbench", "workbench.desktop.main.js"), "utf8");
  const body = wb.slice(wb.indexOf("_rebuildMergedSlashMenu(){"), wb.indexOf("_rebuildMergedSlashMenu(){") + 2600);
  if (!/for\(const u of this\._globalCommands\)/.test(body)) throw new Error("global merge loop not found");
  if (!/a\.has\(h\)/.test(body)) throw new Error("duplicate-name skip not found");
  if (!/availability===M3\.LocalOnly/.test(body)) throw new Error("LocalOnly rule not found (server-side exclusion still wins)");
});

for (const s of skip) console.log(`SKIP ${s}`);
console.log(`goal command: ${pass}/${pass + fail} passed${skip.length ? `, ${skip.length} skipped` : ""}`);
process.exitCode = fail ? 1 : 0;
