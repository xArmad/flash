#!/usr/bin/env node
/**
 * @proof-kind switch
 *
 * The open-findings ledger for the bug hunt. A reviewer that is still working can
 * leave the tree in a state its own proofs reject; that is fine, but the findings
 * must not be lost or silently "fixed" by loosening a test.
 *
 * This file lists every finding that is still OPEN, with the proof that will close
 * it. `_proof_goal_audit_gate.mjs` must stay green, and this ledger must be empty,
 * before the no-bugs goal can pass.
 *
 * Usage: node bridge/_proof_goal_findings_open.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * One entry per open finding. Remove an entry only when its proof passes for the
 * right reason (the defect is gone, not the assertion weakened).
 */
export const OPEN_FINDINGS = [
  {
    id: "CMD-BACKTICK-ESCAPE",
    where: "~/.cursor/commands/judge.md (and its workspace copy)",
    what: "48 backticks are escaped with a backslash, so the text renders as \\` literally in the command.",
    closes: "F8 in _proof_goal_command_portable.mjs",
    owner: "commands/docs reviewer",
  },
  {
    id: "CMD-HAND-NAMED-GOAL",
    where: "~/.cursor/commands/goal.md",
    what: "The command offers naming a goal by hand, but the hook only adopts `pending`; a hand-named goal never binds to a chat.",
    closes: "F9 in _proof_goal_command_portable.mjs, or the command text is corrected",
    owner: "commands/docs reviewer",
  },
  {
    id: "CMD-DOUBLE-QUOTE-ARGS",
    where: "~/.cursor/commands/goal.md",
    what: "The argument rule forbids double quotes, which PowerShell strips, without telling the reader to quote with single quotes instead.",
    closes: "F11 in _proof_goal_command_portable.mjs",
    owner: "commands/docs reviewer",
  },
  {
    id: "CMD-DOUBLED-SEPARATOR",
    where: "~/.cursor/commands/goal.md",
    what: "The fallback path uses a doubled Windows separator (%USERPROFILE%\\\\Documents).",
    closes: "F8/F9 in the command proofs, and a manual read of the installed file",
    owner: "commands/docs reviewer",
  },
];

/** A machine-readable copy, so the gate can refuse to pass while findings remain. */
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.stdout.write(`${JSON.stringify(OPEN_FINDINGS, null, 2)}\n`);
  process.stdout.write(`\n${OPEN_FINDINGS.length} finding(s) open\n`);
}
