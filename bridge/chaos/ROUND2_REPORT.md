# Round 2 — goal system, end to end (chaos audit)

Audit of the whole `/goal` machinery as Cursor actually runs it, not one file at a
time. Everything below was measured in this session on Windows, Node 24.

How to run it yourself:

```powershell
node bridge/_proof_goal_chaos.mjs            # 33 cells, 500-turn soak, ~65 s
node bridge/_proof_goal_chaos.mjs --quick    # 120-turn soak, ~20 s
node bridge/chaos/red-green.mjs <dir>        # the three fixed bugs, against any copy of the modules
```

The harness never reaches the network and never touches the real store: it is
declared `@proof-kind offline`, every path is a temp `FLASH_GOAL_DIR` /
`FLASH_GOAL_CHECKS_DIR`, and every judgement is a local stub process.

## How it drives the system

- **Goal start** goes through the real command: `goal.mjs set-any pending '<text>'`.
- **Every stop** is a real `goal-hook-entry.mjs` process with the payload Cursor
  sends — every key this machine's own `events.jsonl` recorded:
  `conversation_id, generation_id, model, model_id, model_params, status,
  loop_count, session_id, hook_event_name, cursor_version, workspace_roots,
  user_email, transcript_path`.
- **A transcript** is written turn by turn at `transcript_path`, ending each turn
  with `{"type":"turn_ended","status":...}` exactly as Cursor does.
- **The judge** is a local script behind `FLASH_GOAL_JUDGE`. It can be fixed, can
  answer garbage, can be slow past the timeout, or can read the turn number out
  of its prompt and answer for that turn (so a skipped turn never shifts a plan).

## The scenario matrix

`PASS`/`FAIL` is from the 33/33 run on the current tree.

| Cell | Scenario | Expected | Result |
|---|---|---|---|
| L1 | `set-any pending` starts one unbound goal | active, unbound, 0 checks, no judge call | PASS |
| L2 | first stop adopts it, judges once, prompts once | adopted; 1 check; 1 prompt; judge called once | PASS |
| L3 | a second chat stops mid-lifecycle | no prompt, no judge call, no goal written | PASS |
| L4 | turn 2 on its own generation | judged; judge's reason reaches the worker | PASS |
| L5 | met verdict | completes exactly once; a later stop is silent and unjudged | PASS |
| L6 | the event log | hook-invoked, bind-before-judge, 2 judged, 1 completed; 5 stops logged | PASS |
| L7 | `status` | same story: complete, checks 3, the met reason | PASS |
| X1 | `status:"aborted"`, clean transcript | silent, unjudged, `turn aborted` recorded; next turn still drives | PASS |
| X1b | stop recorded in transcript | goal paused, recorded, never judged, later turns silent | PASS |
| X2 | window reload (new generation) | keeps driving on the new generation | PASS |
| X3 | redelivered stop (same generation, loop back to 0) | one prompt only; a new generation does drive | PASS |
| X4 | transcript truncated mid-row | no crash; judged exactly once | PASS |
| X5 | transcript deleted mid-run | judged from recorded evidence; keeps driving | PASS |
| X6 | judge answers garbage ×3 | pauses after 3, one "Goal paused" message, then silent | PASS |
| X7 | judge slower than the timeout | each stop returns under the bound; pauses, 0 checks | PASS |
| X8 | state folder unwritable (ENOSPC on every write) | exits 0, emits JSON, 0 prompts for one turn (never 2) | PASS |
| X9 | goal file deleted between turns | `{}`; `status` says "No goal set"; nothing resurrected | PASS |
| M1 | 10 chats × 10 goals, all stop at once | one goal per chat, own objective in each prompt, 1 prompt each | PASS |
| M2 | 10 chats with no goal, one goal elsewhere | all `{}`, no goal written, the other goal unjudged | PASS |
| M3 | 10 `pending` goals, 10 chats stop at once | no objective adopted twice; each adopters' prompt is its own | PASS |
| S1 | 500-turn soak (not met / waiting / stop / amend / one stall) | terminal exactly once; counters match; bounded growth | PASS |
| S2 | a run that never completes, at the hourly cap | refused at the cap, says why, 0 judge calls; prompts again below it | PASS |
| W1 | workspace folder renamed | seen as a different project: silent, `active`, reason recorded; back on the old path it drives again | PASS |
| W2 | after the rename, another chat | no prompt, no goal created | PASS |
| W3 | goal bound to another project | silent, `another project` recorded | PASS |
| W4 | rename and back | check history intact (2 checks, 2 history files) | PASS |
| W5 | goal bound to a parent folder, sibling opens | silent, `another project` recorded | PASS |
| R1 | recap of the soak | state, checks, amendments, last reason all agree with the record | PASS |
| R2 | recap of a paused goal | "Goal paused:" + the failure reason; `list` shows paused | PASS |
| R3 | recap on 8 corrupt records (`{}`, truncated, `null`, `[]`, wrong types, unknown status) | every verb exits 0; the hook still answers JSON | PASS |
| R4 | recap by chat id vs by `pending` | identical JSON | PASS |
| R5 | recap of a record with only two fields | no crash; names the objective | PASS |
| R6 | recap of an active goal whose last stop was skipped | `not judged last turn: <reason>`; cleared by the next judgement | PASS |

Wall time, measured: ten simultaneous goal chats **0.2–0.6 s**; ten goal-less
chats **0.1–0.2 s**; one stop averages **87 ms**. Cursor's stop-hook timeout in
`.cursor/hooks.json` is **300 000 ms**, so the worst measured case uses 0.2 % of
it.

## Growth, measured

500-turn soak, one chat, with a real amend every 60 judged turns and one
deliberate 3-check stall:

| What | Size after 500 turns | Per 100 turns |
|---|---|---|
| Whole store (`goals/` + check history) | 158.1 KB | **31.6 KB** |
| of which `events.jsonl` (+ its rotation) | 98.3 KB | 19.7 KB |
| check-history files | 465 files | 93 files |
| goal record itself | trimmed to 50 checks | flat |
| injection ledger | 5.2 KB | ~1 KB, capped at 256 KB |
| hook bookkeeping (claims) | 0.3 KB over 600 stops | **0.05 KB** |

Everything that could grow without bound has a ceiling and was seen to hold it:
the goal record keeps 50 checks, the event log rotates at 1 MB, the ledger trims
at 256 KB, the claim folder prunes by age and by a hard count ceiling.

## Bugs found

Three, each reproduced against `git show HEAD` and pinned in
`bridge/chaos/red-green.mjs` (4 failing checks on HEAD, 0 on this tree).

### 1. A `null` goal record crashed every verb — fixed

A file whose JSON is `null` (or `[]`, or a number) parses fine but is not a
record. Eight readers then read a field off it:

- `goal.mjs status <chat>` exited 1 with
  `TypeError: Cannot read properties of null (reading 'boundConversationId')`
  (`resolveGoal`), and `list` threw the same way (`g.conversationId`).
- `linkBoundGoal` threw `... reading 'status')`. The entry point swallows that
  into `{}`, so **a chat with one stray record anywhere in the store silently
  stopped adopting its `pending` goal** — the goal then never gets a turn.
- `updateGoal` would have written the junk back over a real record.

Fix: `readGoal`, `resolveGoal`, `activeGoals`, `linkBoundGoal`, `updateGoal`,
`list` and `followup` treat anything that is not a plain object as absent.
Proof: R3 (8 corrupt records in one store), and red-green R1.

### 2. One `pending` goal adopted by many chats at once — fixed

`linkBoundGoal` listed the unclaimed goals, then renamed one. Two chats that stop
in the same instant both saw the same goal as unclaimed, and both copied it under
their own id — so one `/goal` drove N chats. The live hook is two processes per
stop, so this is the normal case, not a corner.

Reproduced: 8 simultaneous adopters of 8 `pending` goals → `objective 1` adopted
by **7 chats**, one chat adopted nothing, and 7 goal files left behind.

Fix: `claimUnclaimed(file, chat)` takes the record's own lock, re-reads it,
refuses if it is already bound, and writes the binding with `writeJsonAtomic`
before releasing. A loser of the lock returns "not mine" and the caller tries the
next candidate — it never treats "could not lock" as a win.

Proof: M3, and red-green R3 over 14 repeated 8-way races (0 double adoptions).

### 3. `status` never said why an active goal went quiet — fixed

A skip is recorded (`skipReason`) whenever the hook refuses to judge: the hourly
cap, a foreign project, an aborted turn. `status` showed only `lastReason`, the
previous judgement, so a live goal that had stopped prompting looked stalled for
no reason — the exact failure the recap exists to explain.

Fix: the recap prints `not judged last turn: <reason>` while it is current, and
any judgement clears it. Proof: R6, and the soak's own recap (R1).

## Reported, not fixed

**`status: "aborted"` does not pause the goal.** A stop Cursor reports as
`status: "aborted"` (clean transcript) is answered "no goal set / turn aborted",
the goal stays `active`, and the owner's next turn drives it again. `detectUserStop`
would pause it, but it never sees the payload: the earlier "turn did not finish"
guard returns first.

This is the documented contract, not an accident:
`_proof_goal_hook_order.mjs` states "an unfinished turn (aborted, error) ->
silent" and `_proof_goal_interrupt.mjs` P4 asserts an aborted turn is not
followed up and is *not* paused. Both files are owned by other reviewers, so this
audit asserts only the stop the tree promises (X1b: a transcript
`turn_ended: aborted` pauses the goal) and leaves the `status`-only case as an
owner decision. Changing it is a ~6-line move of the `detectUserStop` block above
the `turnState` guard, plus updating those two proofs.

**A transient `STALL_LIMIT is not defined`** appeared mid-session while other
edits to `goal.mjs` were in flight, and went away without action; it was not
reproducible against any settled copy of the file.

**Peer files broken while this audit ran** (not this reviewer's, left alone):
`goal-hook.mjs` imported `usableEffort` from a module that printed its CLI output
on import, so the hook emitted 18 lines of JSON before `{"followup_message":...}`
and every strict-JSON proof failed; `goal-judge.mjs` / `_proof_r2_*` were mid
rename of `usableEffort` (`ReferenceError`) during the last full-suite run.

## Live goals

`f796d3b9-cfea-4560-b85d-64bfba908918` and
`f04b0c7a-2b19-4726-abd7-dc71ffed9d11` were read only. Every event in the live
`events.jsonl` since the audit started belongs to the four real chats; no
sandbox wrote to them, and their files still hold their own `status` and reasons.
