#!/usr/bin/env node
/**
 * Install Flash's `/judge` command, the way `/goal` is installed.
 *
 * Cursor merges `**\/.cursor/commands/*.md` into its `/` menu. `/goal` lives at
 * user level so every workspace has it; `/judge` goes to exactly the same place
 * for exactly the same reason: changing the judge should not depend on which
 * repo is open.
 *
 *   node bridge/_install_judge_command.mjs            install (user + this workspace)
 *   node bridge/_install_judge_command.mjs --remove   remove the user-level copy
 *
 * Idempotent: an identical file is left untouched and reported as unchanged.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

const CONTENT = `---
name: judge
description: Choose which model judges a /goal, and how hard it reasons
argument-hint: [deepseek | qwen | claude | effort low|high|max|xhigh | model <id> | status | test]
---
The user wants to change the model that judges goals. $ARGUMENTS may be empty.

The judge settings live in one file, \`<flash>/bridge/state/goal-judge.json\`
(schema: \`judge\`, \`model\`, \`effort\`). The goal hook reads it on every turn, so a
change takes effect on the next judged turn - and the judge is one setting for
the whole machine, not this chat: the goal is per chat, the judge is not.

\`<flash>\` is the Flash install. Resolve it in this order: the \`FLASH_ROOT\`
environment variable, this workspace if it contains \`bridge/goal-judge.mjs\`,
otherwise \`%USERPROFILE%\\Documents\\reversecursor\`. If none has the file, answer
in one sentence that Flash is not installed and change nothing.

Do exactly one of these:

- **No arguments, or \`status\`** - run
  \`node "<flash>/bridge/goal-judge.mjs" show\` and report one line: the judge
  model and its effort. Change nothing.
- **\`deepseek\`** - run \`node "<flash>/bridge/goal-judge.mjs" deepseek\`.
- **\`qwen\`** - run \`node "<flash>/bridge/goal-judge.mjs" qwen\`. The local Qwen4
  35B A3B Uncensored row (Basalt on 127.0.0.1:8081, engine routed-ask).
- **\`claude\`** - run \`node "<flash>/bridge/goal-judge.mjs" claude\`.
- **\`effort low\` | \`effort high\` | \`effort max\` | \`effort xhigh\`** - run
  \`node "<flash>/bridge/goal-judge.mjs" effort <level>\`. Effort applies to
  DeepSeek and Qwen only (Claude accepts none). DeepSeek's levels are low, high,
  and max; Qwen's are low, high, and xhigh (its default).
- **\`model <id>\`** - run \`node "<flash>/bridge/goal-judge.mjs" model <id>\`.
- **\`test\`** - run \`node "<flash>/bridge/goal-judge.mjs" --probe\` and report
  which row answered, or the exact reason it did not.

After a change, confirm with one short sentence naming the new model and effort.
Do not run \`--probe\` unless the user asked for \`test\`: it costs a real call.
Never paste the whole config file back to the user.

$ARGUMENTS
`;

export function installJudgeCommand({ root = ROOT, home = os.homedir(), user = true } = {}) {
  const out = { written: [], unchanged: [], skipped: [] };
  const targets = [];
  if (user) targets.push(path.join(home, ".cursor", "commands", "judge.md"));
  targets.push(path.join(root, ".cursor", "commands", "judge.md"));
  for (const file of targets) {
    try {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === CONTENT) { out.unchanged.push(file); continue; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Write beside the target, then rename: a failed write can never leave a
      // half-written command that Cursor loads.
      const tmp = `${file}.${process.pid}.new`;
      fs.writeFileSync(tmp, CONTENT, "utf8");
      fs.renameSync(tmp, file);
      out.written.push(file);
    } catch (e) {
      out.skipped.push(`${file}: ${e.message}`);
    }
  }
  return out;
}

export function removeUserJudgeCommand({ home = os.homedir() } = {}) {
  const file = path.join(home, ".cursor", "commands", "judge.md");
  try { fs.rmSync(file, { force: true }); return { removed: file }; } catch (e) { return { error: `${file}: ${e.message}` }; }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const result = process.argv.includes("--remove") ? removeUserJudgeCommand() : installJudgeCommand();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
