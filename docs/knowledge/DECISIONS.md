# Decisions

Newest at the bottom of each group. Each decision names the owner's words it serves, the
evidence that forced it (measured by the coordinator on 2026-11-19/20 unless marked), and
what it replaces. Change a decision only by adding a new one that says what it supersedes.

## Cycle 01 (2026-11-19, ideation round 1)

### D1. One turn status contract

Every turn and every subagent child publishes its state through one versioned, sequenced
event (`contracts/flash-status.md`). The provider host stores and forwards it without
reading request bodies. The ⚡ pill, the control panel and the chat strip only render it.

- Serves: message 9 ("idk what's going on"), message 23 ("routed to *model name*").
- Evidence: the pill keeps last-known usage over a dead chat (`bridge/flash-switch/extension.js:134`);
  the engine's live cooldown table (`GET /__byok-api__/api/route-health`, `api/cursor/handlers.rs:57`)
  is read by no owner surface; four subagents died tonight with three different labels for one cause.
- Replaces: status guessing in the pill, panel and strip; raw provider text as the only failure signal.

### D2. An exhausted model never kills a turn

When every route of the requested model is cooling, the engine diverts once to that model's
configured rescue row with a visible label ("switched to X; Y back at <local time>"). With no
rescue row configured it holds the turn with a visible countdown up to a cap, then ends with a
named, actionable reason. It never calls a cooling row. The rescue target is stored
configuration, never a hand-written list. Initial configuration: DeepSeek V4.1 Flash rescues
to Hy4 Flash Free (the owner's own fallback choice, messages 17/18). Applies to chats and
subagents alike.

- Serves: messages 8, 15, 18.
- Evidence (corrected 2026-11-19 23:00, see D16): on 2026-11-20 between 03:32:51Z and 03:33:59Z,
  17 turns ended with "no configured route can serve this request" although the newest Go account
  (row `bf24…`, listed as "(live)") had room; cycle-01 routing research traced that to a half-open
  probe-lease race, not to real exhaustion. Seven of this swarm's subagents died of that error or of
  the post-network-hold 402 (D3). A network outage gets a 900 s hold
  (`provider/transport_fault.rs`), a "no route" verdict got 0 s.
- Replaces: `all_routes_cooling` as a bare terminal error (`api/cursor/inference.rs:657-669`).

### D3. The network hold lives inside the route policy

Whatever a provider answers after a network hold (402, 429, quota, balance) is classified by
the same route policy as any other answer: the cooldown is armed and the next route is tried.

- Evidence: all 61 `402 Payment Required` errors in the 2026-11-20 engine log are on call ids
  that first logged "the network is back; the provider answered". The hold re-issues the
  original invocation outside the policy, so the 402 reached the caller with no hop and no cooldown.
- Replaces: a hold wrapper that returns provider errors past the policy.

### D4. Names and absolute times, never hashes

Every owner-visible string names accounts and models by display label and gives the local
reset time; a failure list never labels a route "(live)".

- Evidence: the all-routes message prints five 16-hex ids and "(live)" for a route that did not
  serve (`provider/route_health.rs:469,474`); its test locks the hash text in (`:858`).

### D5. The owner's text is never dropped by context shaping

Replace drop-oldest trimming with ledger compaction: every user message kept verbatim, old tool
output compacted to retrievable stubs, the stable prompt prefix preserved. Designed in cycle 01,
built in cycle 02.

- Evidence: `api/cursor/inference.rs:2901` (`*history = kept`) cuts the oldest messages with no
  summary; 309 cuts on 2026-11-20; one call on 11-19 went from 4,630 to 1,912 messages.

### D6. Measure before tuning

Log the cache hits of every native DeepSeek call and the route that served every turn.

- Evidence: engine logs 11-06..11-14 carried `cache_read_tokens` (98.22% of 2.91 B input tokens
  over 560 runs); no such line after 11-14, so current cache behaviour is invisible.

### D7. One credential store, zero plaintext copies

Keys live once, encrypted at rest (Windows DPAPI). Legacy files become generated outputs of one
writer, then are deleted after a measured week of zero reads. Design in cycle 01, migration later.

- Evidence: 340 plaintext `bridge/go-accounts/homes/*/auth.json` copies (tail `Yj`) while the
  shared `the old agent login file (removed)` holds a different Go key (tail `zG`): the stores have drifted.
  The engine keeps `model_configs.api_key` in plaintext SQLite. (Last two characters only.)

### D8. Publishable by construction

The secret gate catches the owner's real key shapes, allows named test fixtures, and denies
dump paths; reverting a message cancels any pending cache-keepalive replay of it.

- Evidence: `bridge/_audit_secret_scan.mjs:15` (`/\boc[-_][A-Za-z0-9]{24,}/`) returns false on a
  fake `oc_sk_` key; `forgetKeepalive` (`bridge/claude-desktop.mjs:1975`) has no caller, and
  `bridge/cache-keepalive.mjs:58,61,89` replays the exact prior body twice at 240 s.

### D9. Liveness: progress or a reason within 5 seconds

Every turn shows a first visible event within 5 s, or its named phase, elapsed time and next
action. Turn on Cursor's own stall watchdog. Never resubmit a user message automatically.

- Evidence: of 759 Cursor pre-network registration waits in 108 request-trace logs, 8 never
  closed, all but one within 15 s of a window loading; 0 of 726 later ones. Cursor 3.30.8 ships a
  stall watchdog (`simulated_thinking_error_timeout`) gated off by default.

### D10. Bounded engine state

The hot engine database gets a 1 GiB budget; bulk history moves to content-addressed files.
Measure table sizes on a copy first. Not a claimed fix for any wedge: no evidence ties the
93 GB file to the 11-18 wedge or the 11-19 exits.

### D11. One source per fact, enforced

Ports, model rows, account rows and routing policy each have one owner. Two routing authorities
exist today: `bridge/routing.mjs` (Claude) and the Rust engine (Go/Direct), with different
cooldown defaults. AGENTS.md's claim that `routing.mjs` owns both is wrong and is corrected.

### D12. Dead the engine paths are removed

The engine still logs "use Multitask Task on the engine Flash" (`cursor/services/background_composer.rs:49`,
121 times on 11-20) although AGENTS.md says there is no the engine. Such strings, dead exports and the
pinned homes are removal work.

### D13. SUPERSEDED by D16 (was: run subagents on Hy4 Flash Free while DeepSeek is exhausted)

The premise was false. Kept here so nobody repeats it.

### D14. Where shared memory lives

Decisions, contracts and the owner's words: `docs/knowledge/` (committed). Raw subagent output
and file ownership: the scratch board outside the repo (see `README.md` for why).

### D15. The workspace engine's runtime files are not this repo's

`workspace/`, `PROGRESS.md` and `.cursor/rules/workspace-state.mdc` are written by the workspace
engine (a separate tool that records the owner's messages and runs acceptance checks). They are
untracked today and get ignore rules, never edits or deletions. The owner's words that matter to
Flash are curated into `VISION.md`, which is committed.

- Evidence: `git ls-files` lists none of them; they hold the owner's raw messages, which the
  publishability rule (D8, owner message 7) keeps out of a public repo.

### D16. Every subagent runs on DeepSeek V4.1 Flash: High for research and plan, Low for execute (supersedes D13)

Owner, 2026-11-19 22:50: "only deepseek v4.1 flash subagents, High effort for research and plan,
low effort for execute." and "There's literally nothing exhaused on the last Go account I added".

- What was wrong: the coordinator concluded "every DeepSeek route is exhausted" from the engine's
  own error text and switched the swarm to Hy4 Flash Free (D13). That error was the bug itself: the
  newest Go account (row `bf24…`) had room the whole time (engine meter at 22:52 local: 5-hour 43%,
  weekly 33%, monthly 16%; the owner's OpenCode dashboard showed 42% / 33% / 16%), and 412 DeepSeek
  invocations ran in the half hour before this decision with zero "no configured route" errors.
- Lesson: never infer account capacity from Flash's own failure text; read the provider meter
  (`GET /__byok-api__/api/route-health`, `meters[]`) or the provider's dashboard first.
- Consequence: all subagents, including implementers, use DeepSeek V4.1 Flash; research, planning,
  review and verification at High, implementation at Low. The Hy4 implementers of cycle 01 were
  stopped and replaced; their committed work is reviewed like any other.

### D17. A merged fix is not a fix until the running supervisor and engine carry it (cycle 02 round 2)

Every "fixed" claim in `DECISIONS.md` names the commit AND the binary that serves turns, because a
merged commit and the live engine can disagree for a day.

- Evidence (2026-11-20 09:00-09:20Z, measured): the live engine was built 2026-11-19 11:14
  (`sha256 D4092C77…`), while the checkout already held `cd84d13` (429 hotfix), `eb78809` (status
  plane), `c74ad01`/`37df930` (labels, same-row network retry). The live log still produced 504
  turns ending `no configured route can serve this request: … bf2495819b974325 (live) … this turn
  was not sent` in that window, with a message whose text exists in no merged source — four subagents
  of this round died of it. The idle-gated swap scheduler has waited since 00:03 (a 15 s window of 0
  provider calls has not occurred with 74 open Cursor sessions).
- Consequence: the VERIFY step judges the live product, not the branch; it cannot start until the
  running binary's hash is the one built from the reviewed branch, and it records that hash.
- Consequence for the cycle: the coordinator verifies and rebuilds the staged binary from the
  reviewed branch content before every swap, and the swap is the deploy event, not the merge.

