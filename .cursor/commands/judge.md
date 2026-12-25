---
name: judge
description: Choose which model judges a /goal (globally or for this chat), and how hard it reasons
argument-hint: [deepseek | qwen | claude | effort <level> | <model name> [<level>] | status | test | chat [<model name> [<level>]|deepseek|qwen|claude|effort <level>|off|test]]
---
The user wants to change the model that judges goals. $ARGUMENTS may be empty.

The global judge settings live in one file, `<flash>/bridge/state/goal-judge.json`
(schema: `judge`, `model`, `effort`). A chat can also have its own judge in
`<flash>/bridge/state/goal-judge-chats/` keyed by the chat's id; it stores the
same three fields and is used with the exact same behaviour. A chat with no
chat-level judge uses the global judge, and any number of chats can each have
their own. Only the routing differs: the judge chosen for this chat when one is
set, otherwise the global one.

`<flash>` is the Flash install. Resolve it in this order: the `FLASH_ROOT`
environment variable, this workspace if it contains `bridge/goal-judge.mjs`,
otherwise `%LOCALAPPDATA%\Flash`, then `%USERPROFILE%\Documents\reversecursor`. If none has the file, answer
in one sentence that Flash is not installed and change nothing.

`chat ...` commands scope to THIS chat by default. Cursor exports the chat's id
to shells as `CURSOR_CONVERSATION_ID`; `node "<flash>/bridge/goal-judge.mjs"
chat ...` reads it. `--chat <id>` targets a named chat explicitly. Commands
without `chat` always change the global judge.

A model can be named the way the user says it ("Opus 5.5", "Deepseek v4.1 flash") or
by its id; the command finds it in Flash's model list and picks the right provider.
When the user only names a model, that means `model`: `/judge opus 5.5` is
`model opus 5.5`, and `/judge chat opus 5.5` is `chat model opus 5.5`. If the
command answers that the name is not in the model list, tell the user so.
An effort level may follow the name: `/judge chat opus 5.6 xhigh` is
`chat model opus 5.6 xhigh`.

Do exactly one of these:

- **No arguments, or `status`** - run
  `node "<flash>/bridge/goal-judge.mjs" show` and report one line for the
  global judge (model and effort). If `CURSOR_CONVERSATION_ID` is set, also run
  `node "<flash>/bridge/goal-judge.mjs" chat show` and report one line for this
  chat: either its own judge (when `scope` is `chat`) or that it uses the global
  judge. Change nothing.
- **`deepseek`** - run `node "<flash>/bridge/goal-judge.mjs" deepseek` (global).
- **`qwen`** - run `node "<flash>/bridge/goal-judge.mjs" qwen` (global). The local Qwen4
  35B A3B Uncensored row (Basalt on 127.0.0.1:8081, engine routed-ask).
- **`claude`** - run `node "<flash>/bridge/goal-judge.mjs" claude` (global).
- **`effort low` | `effort medium` | `effort high` | `effort xhigh` | `effort max`** - run
  `node "<flash>/bridge/goal-judge.mjs" effort <level>` (global). DeepSeek's levels are low, high,
  and max; Qwen's are low, high, and xhigh (its default). A Claude judge takes the
  levels Anthropic publishes for that model; `effortChoices` in `show` lists them.
  If the command refuses a level, tell the user which ones it named.
- **`model <name or id>`** - run `node "<flash>/bridge/goal-judge.mjs" model <name or id>` (global).
- **`test`** - run `node "<flash>/bridge/goal-judge.mjs" --probe` (global) and report
  which row answered, or the exact reason it did not.
- **`chat` or `chat status`** - run `node "<flash>/bridge/goal-judge.mjs" chat show`
  and report one line for this chat's judge: its own override (judge, model and
  effort) when set, otherwise that it uses the global judge, naming which one.
- **`chat deepseek` | `chat claude` | `chat qwen`** - run
  `node "<flash>/bridge/goal-judge.mjs" chat <provider>` to set THIS chat's judge
  (global unchanged, other chats unchanged).
- **`chat effort <level>`** - run `node "<flash>/bridge/goal-judge.mjs" chat effort <level>` to set this
  chat's effort. Same effort rules as above.
- **`chat model <name or id>`** - run
  `node "<flash>/bridge/goal-judge.mjs" chat model <name or id>` to set this chat's judge
  to that model (global unchanged, other chats unchanged).
- **`chat off` (or `chat clear` / `chat remove`)** - run
  `node "<flash>/bridge/goal-judge.mjs" chat off` to remove this chat's judge;
  this chat then uses the global judge again.
- **`chat test`** - run `node "<flash>/bridge/goal-judge.mjs" chat test` and report
  which judge answered for this chat, or the exact reason it did not.
- **`chats`** - run `node "<flash>/bridge/goal-judge.mjs" chats` and report the
  chats that have their own judge.

After a change, confirm with one short sentence naming the new model and effort
(and that it applies to this chat when a `chat ...` verb was used).
Do not run `--probe` or `chat test` unless the user asked for `test` or `chat test`: it costs a real call.
Never paste the whole config file back to the user.

$ARGUMENTS
