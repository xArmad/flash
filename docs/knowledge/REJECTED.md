# Rejected

Ideas proposed or tried and rejected, with the reason. Do not retry one without new evidence
that answers the reason.

| Idea | Why rejected | Source |
|---|---|---|
| Pay-as-you-go extra usage as the fallback after the Go subscriptions | Not subsidised like the subscriptions; the owner rejected it. | Owner message 3 |
| Restoring the the engine agent / the engine worker route | Removed on purpose (AGENTS.md); its leftovers are removal work (D12). | AGENTS.md, D12 |
| Shrinking the engine DB as "the fix" for the 11-18 wedge | No evidence ties the 93 GB file to the wedge or to the 11-19 exits; the WAL is a normal 4.7 MB now. Bounding it is capacity work (D10). | Cycle 01 resilience research |
| Auto-resubmitting a message that Cursor never sent | Can duplicate a user turn; the fix is visibility plus a one-click retry. | D9 |
| Retrying a route that is cooling to "check" it | The engine already knows the reset time; a call wastes quota and time (owner message 8). | D2, D3 |
| Source-text regex proofs as the main test style | They broke on every rewording and hid real failures; drive the code instead. | AGENTS.md |
| Scratch notes inside the project folder | A new chat ingested another chat's dumps from the project (`.cursor/rules/no-project-cwd-dumps.mdc`). | D14 |
| A single global key file (Cursor-BYOK style) | Causes store drift and caps Flash at Cursor's own BYOK limits. | D7 |
| A fresh meter reading always clears a refusal-sourced cooldown | A refusal is the provider's own answer to a real call; a forecast must not erase it (IDEATE round 2, I1 R3 and its own §a.3 disagree; the coordinator kept the conservative rule). What was adopted instead: provenance, one arm log line and per-row persisted merges. | `cycle-01/MERGE-round2.md` |
| Auto-enrol every Go row of the same model as its own rescue row | Deferred, not rejected on merit: D2's stored configuration stands and the rescue seed is a coordinator action. Revisit in cycle 03 with the hold's live evidence. | `cycle-01/MERGE-round2.md` |

## Cycle 01/02 history (the reasoning behind the table above)

Most of these were tried in code before they were written here; the rule "do not
retry without new evidence" exists because a re-try already happened once.

| Idea | Why rejected | Source |
|---|---|---|
| A coordinator doing the work itself instead of a swarm | The owner, 2026-11-19 21:02: "You're the COORDINATOR, not a worker"; and a single worker's pass reworded more than it changed. Every step gets its own swarm (IDEATE, PLAN, IMPLEMENT, VERIFY). | Owner message 23; `cycle-01/plan/MERGE-round1.md` |
| The network hold wrapping the route policy from the outside (re-issuing the original invocation) | After a wifi blip the retry landed on the dry row the chat asked for, and the provider's 402 escaped the policy with no cooldown and no hop: 61 of one day's 402s. The hold belongs on the row the policy selected, inside the loop. | F13 (`BOARD.md`); D3; `hold-or-divert.md` "Decision outcomes" |
| Printing a 16-hex row id, or the word "(live)", in an owner-visible string | The owner cannot correlate a hash with an account, and "(live)" was printed for a row that refused the turn. Names and absolute local times instead. | D4; `provider/route_health.rs` (old `all_routes_cooling`) |
| A hand-written list of rescue rows, or a separate `child_fallback_model` | A second authority drifts from the rows it names; the rescue is stored configuration (`model_rescues`), one target for chats and children alike. | D2; P1-routing "Round 2" (rejects I4's separate setting) |
| A second routing authority in Node (`bridge/routing.mjs`) for the engine's routes | Two authorities with different cooldown defaults is the drift D11 exists to stop; the Node side consumes the contract instead. | D11; P1-routing "Round 2" |
| Making `model_fallbacks` non-authoritative in cycle 01 | Its removal is a migration, and removing a live override without a proof is a regression risk; the rescue uses a separate key. Deferred, not forgotten. | P1-routing "Round 2", "Disagreements" |
| Not repeating the hold for a request time-out | A time-out is a transport fault that does not hold (`TransportFault::holds() == false`): holding it would wait the full cap on a provider that already answered. | `hold-or-divert.md` mapping rules; `transport_fault.rs` |
| A UI heartbeat invented by the route policy | The 5 s heartbeat is the status plane's event (`flash-status.md`); an engine frame during a hold would spend Cursor's resume-guard strike. | P1-routing "Round 2" (I1 idea 4); `flash-status.md` |
| Guessing account capacity from the engine's own failure text | That text was the bug: the newest Go account had room the whole time. Read the meter or the provider's dashboard. | D16 |
| A second-pass "reword and recolor" of the same code | The owner, 2026-11-19 21:02: "a pass that only rewords, recolors or renames things is a wasted pass"; each cycle must change behaviour a driven test can see. | Owner message 23 |
