# How `/goal` behaves across a chat, a reload and a restart

This answers six questions in plain language. Each answer says what happens, why,
and what is proven by a test versus what needs Cursor itself to observe. The tests
live in `bridge/_proof_goal_lifecycle.mjs` (run it any time with
`node bridge\_proof_goal_lifecycle.mjs`), except section 6, which is
`bridge/_proof_goal_amend.mjs`.

The short version:

- **A goal belongs to one chat.** Starting a goal in one chat never blocks or
  disturbs a goal in another chat.
- **A reload or a restart does not lose the goal.** The condition, the proof you
  recorded, the check history and the chat it belongs to are all saved on disk, so
  the next turn in that chat keeps driving the goal.
- **The conversation's history is Cursor's, not the goal's.** The goal keeps its
  own objective and evidence forever; the full back-and-forth lives in Cursor's
  transcript and survives a reload/restart because Cursor keeps it on disk.
- **Two things you should know** (both are in the cheat sheet at the end): reloading
  *in the middle of a turn* can pause the goal (resume it with `/goal resume`), and a
  goal that is paused, completed or judged impossible does not restart by itself. The
  one exception is a pause for the judge's quota, which ends once the judge answers.

---

## 1. Starting a second goal while one is already running

### Same chat

Type `/goal …` again in a chat that already has a goal and **that chat's goal is
replaced** by the new one. The old objective is not silently thrown away: its
condition, how many checks it had run and the judge's last note are written to the
append-only event log (`bridge/state/goals/events.jsonl`) as a `replace` entry
before the new goal takes over, and the chat tells you `Replacing this chat's goal:
…`. A brand-new chat is not affected at all.

This is the same rule Claude Code documents ("a new `/goal` replaces the old one").
It is proven by test **L2**.

### Different chat

Type `/goal …` in a second chat and it **just works**, even while another chat's
goal is running. Each chat has its own goal file, keyed by the chat's id, so two
chats never compete for one objective.

> This was broken until now. An old safety guard refused a new goal whenever *any*
> goal was active anywhere on the machine, so a goal in one chat (or an orphaned
> goal left over from an earlier experiment) blocked a perfectly good goal in a
> different chat. It was seen live: with three goals running, this chat could not
> start its own. The guard is gone; the rule is now **one goal per chat**, which is
> what the per-chat, per-project injection already requires. Proven by tests **L1**
> and **L1b**.

### What about an old goal's record — deleted or kept?

- Replacing a goal in the same chat: the live record is overwritten, **but** the whole
  replaced record (condition, evidence, checks, last check) is archived first under
  `bridge/state/goals/archive/<chat>/`, and its condition is also written to the event
  log as a `replace` line. `goal.mjs revert` brings the archived goal back (section 5);
  the archive keeps the last 5 (oldest pruned) — tests **L2**, **R1**, **R2**.
- Two chats that both typed `/goal` before any turn ended: each gets its own slot;
  neither overwrites the other (test **L1b**).
- `/goal clear` is the one thing that deletes: it removes that chat's goal, its check
  history **and** its archive, so a revert cannot resurrect a cleared goal (test **R7**).

### The bug we also fixed underneath this

The shared placeholder the command uses (`pending`) used to fall back to "the first
active goal on the machine" when no unclaimed one was left. That meant
`evidence pending` in one chat could write its proof into **another** chat's live
goal, and `clear pending` could **delete another chat's goal**. It was reproduced
against a real goal in the audit. A placeholder now only ever means this chat's
own goal (Cursor exports the chat id to the command) or an unclaimed placeholder.
There is one exception: a shell that exports **no chat id at all** gets the machine's
only goal, if there is exactly one. A chat that knows its own id never reaches another
chat's goal (`_proof_goal_faults.mjs` **G10**), and a new goal is adopted only by a chat
in the project it was set from (**G11**). Also proven by tests **L3** and **L3b**.

---

## 2. Reloading the Cursor window

**Between turns: the goal continues automatically.** Nothing in the goal is held in
memory. The reloaded window starts the next turn, Cursor runs the Stop hook at the
end of it, the hook reads the goal off disk, the judge checks the newest turn, and
the goal sends the next turn if it is not done. A reload cannot make the goal answer
the *same* turn twice, because each turn has its own id and the goal remembers the
last one it answered; it also cannot swallow the first *new* turn after the reload,
because that turn has a new id. Proven by test **L4**, including a real reload of
the goal state (a fresh process reading the files).

**In the middle of a turn: the goal may pause.** If you reload while a turn is still
running, Cursor ends that turn as *aborted*, and a goal treats any aborted turn as
"the owner stopped this" — it goes quiet until you resume it. This is deliberate: the
opposite behaviour is the STOP-loop the owner had to fight with. `/goal status`
before resuming names the reason (`last check: stopped by you`); `resume` itself
only answers `Goal resumed: …`. Test **L5** covers
that a paused goal stays paused and does not resurrect itself, and that a stale lock
from a killed process never blocks the next write.

What carries the goal across a reload: the **goal file on disk** (condition,
evidence, checks, which chat it belongs to), the **last turn id** (so a repeated stop
is ignored), and **Cursor's transcript** of the chat (the judge reads the newest turn
from it).

---

## 3. Closing the window, then a full PC restart

**The goal is on disk, so it survives both.** When you reopen the chat, the goal is
still `active` and still bound to that chat. The next time a turn ends in that chat,
the hook picks it up and continues it.

One honest caveat: Cursor's Stop hook only runs **at the end of a turn**, so reopening
the window does not, by itself, generate a turn. The goal resumes on the first turn
in that chat after you reopen it (you send a line, or a turn finishes), not completely
on its own with zero interaction. That is a property of how Cursor calls hooks, not of
the goal.

What we checked, and why each one is safe:

- **Conversation id across a restart.** A chat's id is its identity on disk — it is
  the name of the folder that holds the chat's transcript
  (`…\agent-transcripts\<conversation-id>\`), and Cursor keeps that transcript so the
  history is there when you reopen. The goal is stored under the same id, so as long
  as Cursor reopens the same chat, the goal is found. (This is read from how Cursor
  stores chats on this machine; a full restart of Cursor was not performed here.)
- **If Cursor ever did hand back a different id**, the hook does not guess and does
  not inject into the wrong chat — it simply stays silent. Proven: the isolation
  tests and **L3** show a foreign chat never receives another chat's prompt.
- **Stale locks.** A killed process can leave a `*.lock` file behind. The next write
  breaks any lock older than a few seconds instead of waiting, so a restart never
  wedges the goal. Proven by test **L5** (and the older concurrency proof **Y2**).
- **`loop_count` back at 0.** Cursor's own loop counter is not used to limit
  a goal, so it cannot cap or suppress one — proven by test **L5**
  (a turn with `loop_count: 0` is still continued).
- **A goal you paused or finished** does not restart itself after a restart. The
  status is on disk, and a fresh process reads it. Proven by test **L5**.

So: after a restart, an active goal keeps going; a paused or finished one waits for
`/goal resume` (or a new `/goal`).

---

## 4. "Does the context get lost?"

There are two different things people call "context". Only one of them the goal owns.

**The goal's own context — its objective, the proof you recorded, and its check
history — never gets lost.** It lives in `bridge/state/goals/<chat>.json` on disk and
is read fresh every single turn, across reloads, restarts and resumes. This is why a
goal can run for days. Proven by test **L4** (condition, binding, evidence and check
count all come back off disk after a "reload").

**The conversation's history — everything that was said — belongs to Cursor, not to
the goal.** When the judge checks a turn it reads, in this order:

1. the newest finished turn(s) from the chat's transcript (Cursor hands the hook the
   path to it in the stop payload: `transcript_path` → a folder holding
   `<chat>.jsonl`), read by `turnTextFrom` → `transcriptTail`;
2. if the payload carries no transcript (or it cannot be read), the **goal's own
   objective plus the evidence you recorded and the last few check reasons** —
   `evidenceText(goal)`. This is the safety net so the judge is never shown an empty
   prompt and never re-judges a stale turn.

The evidence you recorded goes to the judge on **every** check, with its age. Cursor's
transcript lists the commands a turn ran but not what they printed, so a result counts
only when the agent reports it or records it as evidence (`_proof_goal_faults.mjs`
**G6**, **G7**).

Cursor keeps the transcript on disk, so after a reload or restart the newest turns are
still there to read. Proven by tests **L4** and **L6**: after a "reload" the judge's
prompt contains the objective **and** the newest turn; with no transcript at all it
still contains the objective **and** the recorded evidence, never nothing.

In plain terms: **the goal never forgets what it is trying to achieve**, and the
conversation it is set in is kept by Cursor and read back each turn. The only thing
the goal does not store itself is the full chat log — and it does not need to, because
each turn it is handed the tail of it.

---

## 5. "I re-aimed the goal, then changed my mind — use the older goal directions"

Two questions, and they have different answers. This is the section that keeps them
apart, because conflating them is what made the answer confusing before.

**1. Does the CHAT still have the old goal's context?** Yes. The chat's context is
Cursor's own transcript for that conversation — every message, every tool call, the
whole back-and-forth of both the old goal and the new one. The agent working in that
chat can still read all of it, and the judge reads the newest finished turns from the
same transcript (`transcript_path` → `turnTextFrom` → `transcriptTail`). So "the older
goal directions" are *readable* in the chat: an agent can see what they were and act
on them.

**2. Does the GOAL have the old goal's context?** Not by itself — and this was the
real gap. The goal is a small JSON record (`bridge/state/goals/<chat>.json`): one
condition, one evidence blob, a list of checks. A second `/goal` in the same chat
**replaces** that record. Before this change the replaced record was only *named* in
`events.jsonl` (a `replace` line with the old condition and last check) — the old
condition, the evidence the agent had recorded and the full check history were gone
from anything the judge reads. So a restored goal could have had the old objective
but the new direction's evidence, and the judge would weigh one direction's proof
against the other direction's condition. That is the trap.

**What happens if you literally type** `/goal use the older goal directions in the
same chat`? It is **not** a control verb but an ordinary condition,
so it becomes a *new* goal whose completion condition is that sentence — and it
*replaces* the current one. The previous direction is now archived (below), so no
harm is done, but the sentence itself is not "the old goal".

**The fix — an explicit restore, not a guess.** Each replaced goal is kept whole, per
chat, under `bridge/state/goals/archive/<chat>/` (the last 5 by default; the oldest
are pruned). The whole record is kept — condition, `evidence`, `checks[]`,
`lastReason` — not just the name, so a restore brings back the objective **and** its
recorded proof. Then:

```
node bridge/goal.mjs revert pending          # this chat's previous goal, evidence and all
node bridge/goal.mjs revert <chat-id>        # or an explicit chat id
```

A `revert` restores the objective and its recorded evidence/checks, makes it
`active`, clears the abandoned direction's counters and last verdict, and writes a
`revert` event naming what it **restored** and what it **superseded**. Each revert
*consumes* one archived entry, so typing it again walks further back through that
chat's earlier directions (it does not toggle forward). A revert only ever reads the
chat it was given (an explicit id, or `CURSOR_CONVERSATION_ID`); with no chat, or
nothing archived, it is a **no-op that says so** — it never guesses at another chat's
goal. `/goal clear` drops the archive too, so a cleared goal cannot be resurrected.

So the honest answer to the owner: **the chat kept the context; the goal system now
keeps it too, and gives it back with `revert`**. Without typing `revert`, an ordinary
sentence is just a new goal; the agent can still read the old directions from the
transcript, but the judge would be scoring the new record. Proven by
`bridge/_proof_goal_revert.mjs` (9/9): recovery after a replace, restore brings back
condition *and* evidence, restore never crosses chats, no-previous is a clear no-op,
the judge prompt after a restore carries the restored objective and evidence, the
`revert` event names both goals, `clear` drops the archive, history follows a goal
through adoption, and each revert walks back one goal.

> A related bug this uncovered: through the real command path (`/goal …` →
> `set-any pending`) a second `/goal` in an **already-adopted** chat did *not*
> replace the goal. The command writes to `pending`, but the live goal lives under
> the chat's real id, so the new goal became an orphan `pending` record and the OLD
> objective kept driving the chat. `set` now prefers Cursor's exported
> `CURSOR_CONVERSATION_ID` for a placeholder target, so a re-aim actually replaces
> (and archives) this chat's goal.

---

## 6. "I sent ordinary messages that widen the goal — does the goal widen?"

Two questions, and the two answers are not the same.

**1. Does sending ordinary prompts after a goal update the goal's scope?** No. A
message that is not `/goal …` never touches the goal record. The goal is one small
JSON file per chat (`bridge/state/goals/<chat>.json`, read by `goal.mjs`), and only
`/goal set`, `evidence`, `amend`, `pause`, `resume`, `revert` and `clear` write it. So
"also explore X, don't assume Y" widens what is **said** in the chat, not what the goal
is. Proven by `_proof_goal_amend.mjs` **A12** (an ordinary message leaves `condition`
and `amendments` untouched) and **A13** (the goal record after the sentence is
unchanged).

**2. Is that widened scope accounted for when the judge evaluates?** Only by accident,
and only for a turn or two. The judge is fed `evaluatorPrompt(goal, evidence)`, where
`evidence` is:

- the newest finished turn(s) from Cursor's transcript (`turnTextFrom` →
  `transcriptTail`, the newest **2** turns that ended), or
- when the stop payload has no text, `evidenceText(goal)` (objective + recorded
  evidence + check history).

So:

- **Transcript path (the normal one).** The transcript window happens to contain the
  user's broadening sentence while it is one of the newest two turns, so the judge can
  see the words. But the prompt's `CONDITION:` is still only the original objective,
  and nothing tells the judge the sentence is scope it must require. The judge is
  free to ignore it, and it asks for nothing extra in the completeness test. After two
  more turns the sentence has left the window and the judge no longer sees it at all.
  Proven by **A13** (an older turn's wording is not in the prompt, and the plain
  prompt has no added-scope section at all).
- **No-transcript path.** The fallback carries the objective, the recorded evidence
  and the check history, and **nothing from the chat**. A broadening sentence sent as
  an ordinary message is completely invisible here. Proven before this change:
  `evidenceText` contained no mention of it, and the prompt's added-scope section did
  not exist.

So the honest answer in both cases: **an ordinary message does not widen the judged
scope.** At best the judge glimpses it for a turn or two and may or may not weigh it;
at worst it never sees it. The objective the judge tests is the one `/goal` recorded.

**How to widen it on purpose: `amend`.** Added scope has to be written into the record,
because the record is the only thing the judge always reads.

```
node bridge/goal.mjs amend pending "also explore the exporter path; do not assume the parser is the only entry"
# from inside Cursor this is what the agent runs; `pending` means THIS chat via the exported id
```

or, in the chat, `/goal amend <the extra scope>` (the command routes it to the same
verb, and also routes a leading `amend` typed through `set-any`, so an agent can never
accidentally replace the objective with the word "amend").

- It **appends**: `amendments: [{ at, text }]`, oldest first, the newest 10 kept
  (`MAX_AMENDMENTS`). `condition` is never rewritten, so the record still shows where
  the goal started.
- The judge prompt lists them under `ADDITIONAL SCOPE ADDED LATER BY THE OWNER` and
  says, in as many words, **met=true only when the ORIGINAL objective AND every item of
  the added scope hold**, and never to let an addition replace, narrow or excuse the
  original. `evidenceText` carries the same section, so the no-transcript path
  judges them too.
- The goal's own next turn (`followupFor`) carries them as
  `<additional_scope added="later by the user; still required">`, so the worker is told
  what was added instead of finishing the original while the judge waits for more.
- `goal.mjs status` shows `scope added later: N amendment(s)` and `newest: …`.
- It only ever touches this chat's own goal: a bare `pending` needs Cursor's exported
  id, and there is no "the machine's only goal" fallback on this verb, so a widening
  sentence typed in a chat with no goal is a no-op that says so (**A6**, **A7**).
- Amendments belong to the objective, so they **survive a revert** with it (**A11**)
  and a brand-new `/goal` starts with none.

Worked example: `/goal ship the parser with a green suite`, then later
`/goal amend also explore the exporter path; do not assume the parser is the only entry`.
The record keeps `condition = "ship the parser with a green suite"` and one amendment.
The judge is told both are required, so "parser suite 20/20 green" alone is not a pass
until the exporter path is explored too. Proven by `_proof_goal_amend.mjs` **13/13**
(A1–A13).

---

## Cheat sheet — what to do if…

| You see | What it means | Do this |
|---|---|---|
| You typed `/goal …` and it says `Replacing this chat's goal: …` | You re-aimed the goal in the same chat; the old one was archived first. | Nothing, or `/goal revert` to bring the old one back. |
| You changed your mind after re-aiming — "use the older goal directions" | The chat's transcript still has the old directions; the goal record now can too. | `/goal revert` restores this chat's previous objective **and** its recorded proof. Repeat to walk further back. |
| You widened the goal in an ordinary message ("also explore X") | Only the chat saw it; the goal did not, so the judge may ignore it or lose it after a turn or two. | `/goal amend <the extra scope>` records it; the judge then requires the original **and** the addition. |
| You started a goal in another chat and it worked alongside the first | Correct — one goal per chat. | Nothing. |
| A control verb says `No goal set` while several goals are live | It refused to guess which chat you meant rather than touch another chat's goal. | Run `/goal status` to see this chat's id, then repeat with that id, e.g. `goal.mjs resume <id>`. |
| The goal went quiet after you reloaded **mid-turn** | The interrupted turn looked like a stop. | `node bridge/goal.mjs resume <your chat id>` (or `/goal resume`). Run `/goal status` first: it names why the goal went quiet. |
| The goal went quiet after you pressed **Stop** | That is respected on purpose; it will not nag you. | `/goal resume` when you want it back. |
| The goal is paused with `no progress across N checks` | The stall guard — it was not making progress. | Fix the blocker, then `/goal resume`. |
| You restarted the PC and reopened the chat | The goal is still active on disk. | Send a line in that chat; the goal continues from that turn. |
| You want the exact state | — | `/goal status` (condition, run time, checks, last judge note). |
| The goal is paused after three judge failures, or three turns that ended in an error | Each failure before the third still sent the next turn. | Fix what the message names, then `/goal resume`. |
| The goal is paused for the judge's quota | The judge's provider has no quota left. | Nothing: it goes on once the judge answers again. Or pick another judge with `/judge`. |
| The goal is paused at the hourly prompt limit | One goal may send only so many prompts an hour. | `/goal resume` starts a new count. |
| You want to stop it for good | — | `/goal clear` (removes this chat's goal and its history). |

---

## What changed in the code (for the next agent)

- `bridge/goal.mjs`
  - The "one goal at a time" guard in `set`/`set-any` is replaced by **one goal per
    chat**: a second `/goal` in the same chat replaces it (with a `replace` event
    logged first); another chat's goal never blocks a new one.
  - **Section 5 (2026-12-07):** a replaced goal is archived whole (condition,
    `evidence`, `checks[]`, `lastReason`) under `goalDir()/archive/<chat>/`, the last
    `ARCHIVE_LIMIT` (5) per chat. New `revertGoal(conversationId)` + `goal.mjs revert`
    restores the newest archived goal with its evidence/checks, consumes that archive
    entry (repeat to walk further back), writes a `revert` event naming the restored
    and superseded conditions, and is a no-op naming why when there is no previous
    goal or no chat id. `clearGoal` drops the archive too; `linkBoundGoal` moves a
    goal's archive with it when a placeholder is adopted. `set` now prefers Cursor's
    exported `CURSOR_CONVERSATION_ID` for a placeholder target, so a second `/goal`
    in an already-adopted chat actually replaces (and archives) its goal instead of
    leaving an orphan `pending` record. `set`/`set-any` also dispatch a bare control
    word (`revert`, `clear`, `pause`, …) to that verb, so the free-form command text
    cannot turn `/goal revert` into a goal named "revert".
  - `resolveGoal` no longer falls through to "the first active goal". A placeholder
    (`pending`, `pending-<hash>`, `default`) means this chat's goal (via
    `CURSOR_CONVERSATION_ID`), else an unclaimed placeholder, else the machine's only
    goal — never a foreign chat's goal. `status`/`pause`/`resume`/`clear`/`evidence`
    now act on the **resolved** record.
  - `startGoal` binds a real (UUID) chat id immediately, so the goal is driveable
    from the first stop after a reload; hand-typed labels stay unbound for adoption.
  - Two chats using the shared `pending` slot now get a slot each instead of one
    overwriting the other.
  - `goal.mjs stall` no longer dies on `conversationId` being read before it was
    declared (the whole verb threw a `ReferenceError`).
- `bridge/_proof_goal_lifecycle.mjs` — new proof, 9/9, pinning all of the above.
- `bridge/_proof_goal_interrupt.mjs` — the P7 assertion now pins the **replacement**
  behaviour (it used to pin the refusal that was the bug).
- `bridge/_proof_goal_revert.mjs` — new proof, 9/9, pinning section 5 (section 5 has
  the list). Red before green shown against `git show HEAD:bridge/goal.mjs` (1/9).
- `.cursor/commands/goal.md` + `bridge/_install_goal_command.mjs` — the command text
  explains that a bare `pending` acts on this chat's goal via the exported id, and
  documents `/goal revert` and `/goal amend`.
- **Section 6 (2026-12-07):** new `amendGoal` + `node bridge/goal.mjs amend
  <chat> <scope>` and `/goal amend <scope>`. It appends to `amendments: [{at, text}]`
  (newest `MAX_AMENDMENTS` kept) and never rewrites `condition`;
  `evaluatorPrompt` and `evidenceText` list the additions and require the original
  **and** all of them; `followupFor` carries them to the worker; `status` shows the
  count and the newest; the `set`/`set-any` dispatch routes
  `amend` to it; `resolveGoalFor` refuses any fallback that could reach another
  chat's goal; `revertGoal` keeps a restored objective's amendments and `startGoal`
  starts a new objective with none. The answer to "does an ordinary message widen
  the judged scope?" is **no** (section 6, proven by A12/A13).
- `.cursor/commands/goal.md` + `.cursor/commands/judge.md` (and the two installers
  that generate them) — **2026-12-07, reviewer pass.** Four defects in what the
  text told the agent, each proven by a new check:
  - the installer template wrote `\\\"` into `judge.md`, so 48 of its inline-code
    spans reached the agent as `\`` and `` `HOME ``; the fallback path reached both
    commands as `%USERPROFILE%\\Documents\\reversecursor` (doubled separators).
    `_proof_judge_command_install.mjs` **V8/V9**, `_proof_goal_command_portable.mjs`
    **F8**.
  - `goal.md` step 7 offered a goal "started with a name you choose". `linkBoundGoal`
    adopts only a `pending`/`pending-<hash>` record or the chat's own id, so such a
    goal was never bound and no turn ever followed it (proven directly: a `my-task`
    goal stays `my-task` and is not adopted even with the chat id exported). Step 7
    now says always use `pending` — **F9**.
  - both files told the agent to wrap the condition in double quotes. PowerShell
    5.1 drops inner double quotes and expands `$HOME` inside a double-quoted
    argument (measured: the recorded condition became `make C:\Users\armad tests
    pass`), breaking "verbatim". They now require single quotes — **F11**.
  - `goal.md` step 6 claimed `No goal set` can only mean "several live goals and no
    exported id". It is also the answer when **no goal record exists at all**, and
    its advice ("`/goal status` to read this chat's id") then reads `No goal set`.
    Both misreadings are now named.
- `bridge/flash-switch/judge.js` — the Quick Pick offered three **effort** rows even
  for a Claude judge, where effort is ignored (effort is DeepSeek-only everywhere
  else in the product); it now offers them for DeepSeek and says why they are
  absent for Claude (**C10/C11**). And "Test the judge" ran
  `goal-ask.mjs --probe` with no stdin: `goal-ask` has **no** `--probe` flag and
  exits 2 on an empty prompt, so the row could never report an answer. It now
  runs goal-ask for the **chosen** provider/model/effort with
  `Reply with exactly: JUDGE-OK` on stdin (**C12**, red on the old file: 3 effort
  rows for Claude, `--deepseek` not passed, effort dropped).
- `docs/GOAL-LIFECYCLE.md` — corrected two claims the same probes disproved: §1
  said a bare `pending` can "never" reach another chat's goal (with no exported id
  and one goal on the machine, `status`/`evidence`/`pause`/`resume`/`clear` still
  do; `amend`/`revert`/`set` do not), and §2/the cheat sheet said `resume` "reports
  the exact reason it went quiet" (it answers `Goal resumed: …`; `/goal status`
  names it).

Proof of the fixes (red before green): the probes are in the audit transcript; the
green results are `_proof_goal_command_portable` **11/11** (was 6/6, plus 5 new
checks red on the old text), `_proof_judge_command_install` **9/9** (was 7/7, both
new checks red), `_proof_judge_command` **12/12** (was 9/9, all three new checks red
on `git show HEAD:bridge/flash-switch/judge.js`), the offline suite **101/101**, and
the undefined-name check **0 problems**.
