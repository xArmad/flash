#!/usr/bin/env node
/**
 * §66f 2026-11-01 — redact agent-authored dumps from the user's project cwd.
 *
 * The §66c log-redactor fixed bridge log files; it did NOT touch the agent's
 * own ad-hoc dumps in the user's project folder (e.g.
 * websiteincremental/logs/_dig_*.txt, _chat_*.txt, _ledger_*.md). Those files
 * contain other chats' prompts, agent reasoning, and tool outputs, and are
 * read on every `ls`/`glob` of the project — so a new chat opens, says "hi",
 * runs its orientation sweep, and regurgitates them. (See owner report
 * 2026-11-01 23:20 UTC-6, chat d8212c6d.)
 *
 * This script finds and deletes those files. It is driven by a safe pattern
 * list (prefixes used only by prior agents), not a broad "clean the logs
 * folder" sweep: user-authored logs are left alone.
 *
 * Usage:
 *   node bridge/_s66f_redact_project_dumps.mjs                  # dry run
 *   node bridge/_s66f_redact_project_dumps.mjs --apply
 *   node bridge/_s66f_redact_project_dumps.mjs --project <path>
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const projectIdx = args.indexOf("--project");
const PROJECTS = projectIdx >= 0
  ? [path.resolve(args[projectIdx + 1])]
  : [
      "C:\\Users\\armad\\Documents\\websiteincremental",
      // Add other known agent-touched projects here if needed.
    ];

// Only match files the AGENT writes. Each row: directory relative to project root, filename regex.
const RULES = [
  { dir: "logs", pattern: /^_dig_.*\.(?:txt|md|json)$/i },
  { dir: "logs", pattern: /^_chat_.*\.txt$/i },
  { dir: "logs", pattern: /^_ledger_.*\.md$/i },
  { dir: "logs", pattern: /^_dump_user_msgs\.mjs$/i },
  { dir: "logs", pattern: /^_find_quote\.mjs$/i },
  { dir: "logs", pattern: /^_strip_refusal\.mjs$/i },
  { dir: "logs", pattern: /^_claim_look\.cjs$/i },
  { dir: "logs", pattern: /^_ledger\.mjs$/i },
  { dir: ".", pattern: /^tmp-26ef.*\.txt$/i },
  { dir: ".", pattern: /^tmp-extract\.cjs$/i },
];

let planned = 0;
let removed = 0;
for (const project of PROJECTS) {
  for (const rule of RULES) {
    const dir = path.join(project, rule.dir);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!rule.pattern.test(name)) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      planned += 1;
      console.log(`${apply ? "DELETE" : "PLAN  "} ${full} (${st.size} bytes)`);
      if (apply) {
        fs.unlinkSync(full);
        removed += 1;
      }
    }
  }
}
console.log(`\n${apply ? "removed" : "planned"} ${apply ? removed : planned} file(s). ${apply ? "" : "Re-run with --apply."}`);
