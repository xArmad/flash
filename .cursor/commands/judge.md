---
name: judge
description: Choose which model judges a /goal, and how hard it reasons
argument-hint: [deepseek | qwen | claude | effort low|high|max|xhigh | model <id> | status | test]
---
The user wants to change the model that judges goals. $ARGUMENTS may be empty.

The judge settings live in one file, `<flash>/bridge/state/goal-judge.json`
(schema: `judge`, `model`, `effort`). The goal hook reads it on every turn, so a
change takes effect on the next judged turn - and the judge is one setting for
the whole machine, not this chat: the goal is per chat, the judge is not.

`<flash>` is the Flash install. Resolve it in this order: the `FLASH_ROOT`
environment variable, this workspace if it contains `bridge/goal-judge.mjs`,
otherwise `%USERPROFILE%\Documents\reversecursor`. If none has the file, answer
in one sentence that Flash is not installed and change nothing.

Do exactly one of these:

- **No arguments, or `status`** - run
  `node "<flash>/bridge/goal-judge.mjs" show` and report one line: the judge
  model and its effort. Change nothing.
- **`deepseek`** - run `node "<flash>/bridge/goal-judge.mjs" deepseek`.
- **`qwen`** - run `node "<flash>/bridge/goal-judge.mjs" qwen`. The local Qwen4
  35B A3B Uncensored row (Basalt on 127.0.0.1:8081, engine routed-ask).
- **`claude`** - run `node "<flash>/bridge/goal-judge.mjs" claude`.
- **`effort low` | `effort high` | `effort max` | `effort xhigh`** - run
  `node "<flash>/bridge/goal-judge.mjs" effort <level>`. Effort applies to
  DeepSeek and Qwen only (Claude accepts none). DeepSeek's levels are low, high,
  and max; Qwen's are low, high, and xhigh (its default).
- **`model <id>`** - run `node "<flash>/bridge/goal-judge.mjs" model <id>`.
- **`test`** - run `node "<flash>/bridge/goal-judge.mjs" --probe` and report
  which row answered, or the exact reason it did not.

After a change, confirm with one short sentence naming the new model and effort.
Do not run `--probe` unless the user asked for `test`: it costs a real call.
Never paste the whole config file back to the user.

$ARGUMENTS
