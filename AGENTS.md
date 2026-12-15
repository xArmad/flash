# Flash: guide for coding agents

Read this before changing anything. No human writes code here; the next agent
inherits whatever you leave. Every rule below exists because breaking it
already caused a real incident (see `git log` and `docs/CHANGES.md`).

## Goals (`/goal`)

The owner's one standing objective is a *goal*: a task that outlives a turn.
`/goal <objective>` reaches the model as ordinary text, so these rules are how
the model honours it.

- When a message starts with `/goal ` (or a custom command expands to it), keep
  the objective intact across turns. Do not shrink it to what fits this turn.
- Before starting, restate the objective and name the check that proves it is
  done (a command, a test, a measurement). If the check is not yet known, find
  it from the code first.
- Ending a turn does not end the goal. Make concrete progress and continue on the
  next turn without being re-asked.
- Mark the goal complete only when the check passes, never because work is
  stopping. If the user says `pause`, stop and wait; `resume` continues.
- `/goal status` is the place for the full picture: the objective, what is done,
  what is left, and the check's latest result. `/goal clear` drops it. That report
  belongs in the answer to `/goal status`, not at the end of every turn (see the
  rule below).

### While a goal is active, the owner should never have to say "continue"

A goal is meant to run for hours or days. So, with an active goal (the stop hook
judges it and returns the next turn on its own — see `bridge/goal-hook-entry.mjs`):

- Do not end a turn with a question that only asks permission to continue, and
  do not stop "to report". Keep taking the next concrete step.
- **Never end a turn by listing work that is still open.** "What's still open",
  "remaining", "next steps" and similar at the end of a turn are the exact
  failure a goal exists to prevent. If you catch yourself writing one, the turn
  is not over: do that work now, or if it truly needs the owner, one sentence
  naming the decision — never a menu of unfinished items.
- Report only at these points: the completion check is about to be run (one
  line, saying which check), the check passing (the goal is complete), a hard
  blocker that needs a human decision, or the user's own message.
- Between those points, silence in the transcript is correct; progress shows in
  tool calls and the goal's own `status`/`events.jsonl`, not in prose.
- If a turn must end while the goal is unfinished (context, compaction, a tool
  that needs approval), write one line naming the next step and let the hook
  start it; never end with "let me know if you want me to continue".
- Keep tokens for the work: no restating the plan every turn, no summaries of
  what was already done unless the check needs them.

## Every model gets its real context and efforts

Owner, 2026-12-15, after saying it many times: "never lie about the context
and effort levels ... EVERY AI GETS ITS REAL CONTEXT AND EFFORTS. Embed that
shit in the code."

- A picker row offers exactly ONE context, the window its provider publishes
 (`context_window_tokens`), and exactly the reasoning levels its provider
 publishes (`reasoning_levels_json`). Nothing else, no "Custom", no menu of
 standard sizes, no fallback list chosen by model id, host or provider.
- Only a sync that reads the provider writes those two columns: Claude from
 Anthropic `/v1/models` (`max_input_tokens`, `capabilities.effort`), OpenCode
 from its catalogues (`limit.context`, `reasoning.effort`, `reasoning.toggle`),
 Oathbreaker from `/v1/models` plus the level list its own API states, Gemini
 from the transport's measured `supportedLevels`. A provider that publishes
 nothing gets nothing: no Effort menu, no window claimed.
- Never type a window or a level list into a row writer or into `tuning.rs`.
 `cursor-byok` `tuning::tests` and `bridge/_proof_s247_real_context_and_efforts.mjs`
 fail on any such fallback; do not weaken them, fix the data source instead.

## What runs

```
Cursor ──► cursor-byok (:54370/:56374, vendored Rust, own git) ──► native provider base
              one shared body/quality layer (provider/mod.rs shape_direct_body)
                 ├─ OpenAI Chat (DeepSeek) ──────────────────► OpenCode, direct
                 └─ Anthropic Messages (Claude) ──► bridge/claude-desktop.mjs (:8771)
                                                     OAuth, accounts, cache, usage
                                                    ──► api.anthropic.com

bridge/provider-host.mjs (:8766) mounts the Claude transport on :8771, serves
the shared /control panel and /health (revision, occupied transports, busy turns).
bridge/flash-supervisor.mjs (:8779) keeps the provider host and byok alive.
bridge/flash-switch/ is the Cursor extension (installed as a junction: edits load on window reload).
```

There is no the engine agent, no the engine worker, no web/website completion fallback, and no
second chat engine. The provider host is provider-neutral: it knows transports
and in-flight turns, not any provider's request shapes.

## Where code goes (this keeps both routes equal)

- **Helps any model → the shared layer, never an adapter.**
  - Native provider bodies: `cursor-byok/server/src/provider/mod.rs` `shape_direct_body`,
    backed by `api/byok/context.rs` and `api/byok/tool_results.rs`. Every native
    adapter (Chat, Responses, Anthropic Messages) calls it; there is no skip.
  - Shared context passes that the byok layer does not own live in their own
    modules (`context-dedupe.mjs`, `stale-elide.mjs`); nothing in the request
    path is provider-conditional unless the provider's protocol requires it.
- **Provider-specific → its adapter AND listed** where the shared decision is
  made, with the reason it cannot be shared. A new provider that owns its
  conversation sets `ModelSpec::provider_owns_context` and gets the same
  compaction/reload behaviour without a special case.
- **One source per fact** (a second copy has drifted every time so far):
  live module set = derived from imports (`hot-reload-modules.mjs`); account ids
  (`account-ids.mjs`); always-apply skills (`always-skills.mjs`); workbench patch
  lock (`workbench-lock.mjs`); account routing, limit detection and cooldowns for
  BOTH providers (`routing.mjs`); the supervisor's code list
  (`supervisor-code.json`, hash in `supervisor-rev.mjs`); which Claude models
  exist and how a request must address one (`claude-models.mjs`, from Anthropic's
  `/v1/models`; never a hand-written list); the owner's account pick vs the
  account serving a turn (`claude-accounts.mjs` `useAccount(id, {by})`,
  `active.json` `id` + `preferred`: only the panel sets the pick, a limit moves
  the turn).
- **No synchronous child process in the host** (`execFileSync`/`spawnSync` froze
  every chat for seconds, §74b/§74d); no network call without a timeout
  (`fetchHeaders`).
- **Claude extras stay in `claude-desktop.mjs`:** OAuth/account rotation, cache
  shaping, output room, and Claude-only betas. They are reached through the
  native Anthropic adapter at `http://127.0.0.1:8771/v1/messages`; do not
  duplicate them in `AnthropicProvider` or in the shared body layer.
- **New provider transport:** export a `start…Transport(port)` that returns its
  listening `http.Server`, call it from `provider-host.mjs`, track it with
  `trackServer(server, { provider, registry, isTurn })`, and add its port to the
  health `transports` list. Health, control, busy-turn reload safety and the
  supervisor then cover it with no further change.

## Verify before you claim anything

```powershell
node bridge\_run_proofs.mjs --offline           # every offline proof; must stay all green
node bridge\_check_undefined_names.mjs           # names used but never defined/imported
node bridge\_reload_slot_now.mjs --preflight-only  # exactly what a reload checks; host untouched
node bridge\_proof_provider_host.mjs            # turn registry + live module set
```

- Offline proofs run under `_proof_net_guard.mjs` (no live ports, no internet)
  with logs, state and the OAuth token redirected to a temp sandbox. A proof
  declares its kind in its header: `@proof-kind offline|live|switch|state|manual`.
  Live proofs spend real quota.
- Prefer proofs that drive the code (fake provider, mocked fetch) over regexes
  on source text; source regexes broke on every rewording and hid real failures.
- Show red before green: a new proof must fail on the old code.
- Never point a destructive test at real folders. `/control` and account code take
  `FLASH_CLAUDE_ACCOUNTS`, `FLASH_CLAUDE_ROUTING`, `FLASH_GO_ROOT`, `FLASH_GO_AUTH`, `FLASH_WIRE_LOG`,
  `FLASH_CLAUDE_STATE`, `FLASH_OAUTH_AUTH`; `_proof_s74_control_security.mjs` refuses to
  run unless its sandbox is in use. (`FLASH_CLAUDE_ACCOUNTS` moves the account folders only;
  the shared routing file needs `FLASH_CLAUDE_ROUTING` too — §84.)

## Ship a change

1. Edit; run the checks above.
2. Commit with a message file (`git commit -F <file>`): PowerShell mangles `\"` in `-m`.
3. Reload the provider host, detached, then END YOUR TURN:
   `Start-Process -WindowStyle Hidden -FilePath node -ArgumentList 'C:\Users\armad\Documents\reversecursor\bridge\_reload_slot_now.mjs'`
   It preflights the live modules and both panel scripts, waits until no chat is
   mid-turn (`/health.busy`, the transport's own turn registry) and the host log
   is quiet, then restarts only the host; the Claude transport restarts with it
   and a chat resumes from its newest transcript. Your own chat is mid-turn until
   your reply ends, so do not tail `_reload_slot_now.log` from a tool call. It
   NEVER forces: past its ceiling (6 h) it gives up with exit 75 and an ALERT
   line, and the old code keeps running (§83; the 10 min `-Force` ceiling cut a
   chat in a tool loop). Launch it again at a quiet moment. Read the log next turn.
   `flash.ps1 restart-slot` itself asks `/health.busy` right before the kill and
   exits 76 with the mid-turn chats as JSON; `-Force` cuts them anyway (§77b).
   This holds for a manual restart too. Supervisor changes need Flash off/on;
   extension changes need a Cursor window reload.
4. One short entry at the top of `docs/CHANGES.md`: what changed, why, and the proof.
5. Users get it automatically, with no one in the loop: the post-commit hook (in this repo and in
 `cursor-byok/`; `node bridge\flash-publish.mjs --install-hook` once per clone) mirrors the whole
 committed source, engine included, to github.com/xArmad/flash about a minute after commits go
 quiet. That repo's `.github/workflows/release.yml` gates it, compiles the engine from source and
 publishes the release; every install's extension pulls it (`bridge/flash-update.mjs`). The push
 refuses any credential shape: never commit a secret (the Google OAuth client lives in the ignored
 `bridge/google-client.json`). Only files reachable from `release-files.mjs` entries are installed
 on users' machines; a new runtime file must be referenced from shipped code or added there.
 Log: `%LOCALAPPDATA%\flash-publish\publish.log`; CI: `gh run list --repo xArmad/flash`.

## Don't

- Don't make `.bak` / `.prev` copies: use git.
- Don't batch an edit with a read or run that depends on it in one parallel tool call: they race.
- Don't trust a subagent's report: every finding is a lead until you reproduce it.
- Don't add a Claude-only transform to `claude-desktop.mjs` if it would help DeepSeek too.
- Don't commit logs, sessions, logins or keys (`.gitignore`; scan new folders with
  `bridge\_audit_secret_scan.mjs`).
- Don't leave proven work uncommitted. When the owner reverts a message, Cursor restores every
  file that chat ever edited to its checkpoint: another agent's uncommitted edits to those
  files are erased (§88: a patch vanished while the slot kept running it from memory). Commit
  at each proven step; after any revert, `git status` and `git diff` before continuing.
- Don't edit `bridge/routing.mjs` with the editor tools: they misread its encoding and rewrite
  every non-ASCII character in the file. Use a node replacement script and check the bytes.

## Where the evidence is

- `bridge/flash-slot.log`: provider host startup, transport errors, reopen/replay decisions.
- `bridge/claude-wire.log`: every Anthropic request (cache markers, usage, rate-limit meter).
- `bridge/flash-supervisor.log`: supervisor restarts, host adoption and health.
- `bridge/_reload_slot_now.log`: the last reload's preflight, idle wait and outcome.
