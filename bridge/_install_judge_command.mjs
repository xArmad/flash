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
description: Choose which model judges a /goal (globally or for this chat), and how hard it reasons
argument-hint: [deepseek | qwen | claude | effort low|high|max|xhigh | <model name> | status | test | chat [<model name>|deepseek|qwen|claude|effort <level>|off|test]]
---
The user wants to change the model that judges goals. $ARGUMENTS may be empty.

The global judge settings live in one file, \`<flash>/bridge/state/goal-judge.json\`
(schema: \`judge\`, \`model\`, \`effort\`). A chat can also have its own judge in
\`<flash>/bridge/state/goal-judge-chats/\` keyed by the chat's id; it stores the
same three fields and is used with the exact same behaviour. A chat with no
chat-level judge uses the global judge, and any number of chats can each have
their own. Only the routing differs: the judge chosen for this chat when one is
set, otherwise the global one.

\`<flash>\` is the Flash install. Resolve it in this order: the \`FLASH_ROOT\`
environment variable, this workspace if it contains \`bridge/goal-judge.mjs\`,
otherwise \`%LOCALAPPDATA%\\Flash\`, then \`%USERPROFILE%\\Documents\\reversecursor\`. If none has the file, answer
in one sentence that Flash is not installed and change nothing.

\`chat ...\` commands scope to THIS chat by default. Cursor exports the chat's id
to shells as \`CURSOR_CONVERSATION_ID\`; \`node "<flash>/bridge/goal-judge.mjs"
chat ...\` reads it. \`--chat <id>\` targets a named chat explicitly. Commands
without \`chat\` always change the global judge.

A model can be named the way the user says it ("Opus 5.5", "Deepseek v4.1 flash") or
by its id; the command finds it in Flash's model list and picks the right provider.
When the user only names a model, that means \`model\`: \`/judge opus 5.5\` is
\`model opus 5.5\`, and \`/judge chat opus 5.5\` is \`chat model opus 5.5\`. If the
command answers that the name is not in the model list, tell the user so.

Do exactly one of these:

- **No arguments, or \`status\`** - run
  \`node "<flash>/bridge/goal-judge.mjs" show\` and report one line for the
  global judge (model and effort). If \`CURSOR_CONVERSATION_ID\` is set, also run
  \`node "<flash>/bridge/goal-judge.mjs" chat show\` and report one line for this
  chat: either its own judge (when \`scope\` is \`chat\`) or that it uses the global
  judge. Change nothing.
- **\`deepseek\`** - run \`node "<flash>/bridge/goal-judge.mjs" deepseek\` (global).
- **\`qwen\`** - run \`node "<flash>/bridge/goal-judge.mjs" qwen\` (global). The local Qwen4
  35B A3B Uncensored row (Basalt on 127.0.0.1:8081, engine routed-ask).
- **\`claude\`** - run \`node "<flash>/bridge/goal-judge.mjs" claude\` (global).
- **\`effort low\` | \`effort high\` | \`effort max\` | \`effort xhigh\`** - run
  \`node "<flash>/bridge/goal-judge.mjs" effort <level>\` (global). Effort applies to
  DeepSeek and Qwen only (Claude accepts none). DeepSeek's levels are low, high,
  and max; Qwen's are low, high, and xhigh (its default).
- **\`model <name or id>\`** - run \`node "<flash>/bridge/goal-judge.mjs" model <name or id>\` (global).
- **\`test\`** - run \`node "<flash>/bridge/goal-judge.mjs" --probe\` (global) and report
  which row answered, or the exact reason it did not.
- **\`chat\` or \`chat status\`** - run \`node "<flash>/bridge/goal-judge.mjs" chat show\`
  and report one line for this chat's judge: its own override (judge, model and
  effort) when set, otherwise that it uses the global judge, naming which one.
- **\`chat deepseek\` | \`chat claude\` | \`chat qwen\`** - run
  \`node "<flash>/bridge/goal-judge.mjs" chat <provider>\` to set THIS chat's judge
  (global unchanged, other chats unchanged).
- **\`chat effort low\` | \`chat effort high\` | \`chat effort max\` | \`chat effort xhigh\`** -
  run \`node "<flash>/bridge/goal-judge.mjs" chat effort <level>\` to set this
  chat's effort. Same effort rules as above.
- **\`chat model <name or id>\`** - run
  \`node "<flash>/bridge/goal-judge.mjs" chat model <name or id>\` to set this chat's judge
  to that model (global unchanged, other chats unchanged).
- **\`chat off\` (or \`chat clear\` / \`chat remove\`)** - run
  \`node "<flash>/bridge/goal-judge.mjs" chat off\` to remove this chat's judge;
  this chat then uses the global judge again.
- **\`chat test\`** - run \`node "<flash>/bridge/goal-judge.mjs" chat test\` and report
  which judge answered for this chat, or the exact reason it did not.
- **\`chats\`** - run \`node "<flash>/bridge/goal-judge.mjs" chats\` and report the
  chats that have their own judge.

After a change, confirm with one short sentence naming the new model and effort
(and that it applies to this chat when a \`chat ...\` verb was used).
Do not run \`--probe\` or \`chat test\` unless the user asked for \`test\` or \`chat test\`: it costs a real call.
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
