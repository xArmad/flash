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
export const OPEN_FINDINGS = [];

/**
 * Findings closed this session, kept so the record is auditable rather than just
 * "it's fine now". Each one is verified by the proof named in `closes`, against the
 * INSTALLED command text (what the agent actually reads).
 */
export const CLOSED_FINDINGS = [
  { id: "CMD-BACKTICK-ESCAPE", what: "judge.md/goal.md had backticks escaped with a backslash and rendered as \\`", closes: "F8 (11/11): 0 escaped backticks in the installed files" },
  { id: "CMD-DOUBLED-SEPARATOR", what: "the fallback path rendered as %USERPROFILE%\\\\Documents", closes: "F8: 0 doubled separators in the installed files" },
  { id: "CMD-HAND-NAMED-GOAL", what: "the command offered naming a goal by hand, which the hook never adopts", closes: "F9: the installed text says 'Always use the name `pending`'" },
  { id: "CMD-DOUBLE-QUOTE-ARGS", what: "no rule about PowerShell stripping inner double quotes", closes: "F11: the installed text says 'Quote the action or the condition with SINGLE quotes'" },
];

/** A machine-readable copy, so the gate can refuse to pass while findings remain. */
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.stdout.write(`${JSON.stringify(OPEN_FINDINGS, null, 2)}\n`);
  process.stdout.write(`\n${OPEN_FINDINGS.length} finding(s) open\n`);
}
