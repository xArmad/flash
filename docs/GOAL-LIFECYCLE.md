# How `/goal` behaves across a chat, a reload and a restart

This answers four questions in plain language. Each answer says what happens, why,
and what is proven by a test versus what needs Cursor itself to observe. The tests
live in `bridge/_proof_goal_lifecycle.mjs` (run it any time with
`node bridge\_proof_goal_lifecycle.mjs`).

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
  goal that is paused, completed or judged impossible does not restart by itself.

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
against a real goal in the audit. Now a bare `pending` only ever means: this chat's
own goal (Cursor exports the chat id to the command), or an unclaimed placeholder,
or the machine's single goal — never another chat's goal. Proven by tests **L3**
and **L3b**.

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
opposite behaviour is the STOP-loop the owner had to fight with. Recover with
`/goal resume` (it also reports the exact reason it went quiet). Test **L5** covers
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
- **`loop_count` back at 0.** Cursor's own loop counter is only ever used as a
  ceiling. It restarting at 0 cannot cap or suppress the goal — proven by test **L5**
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
same chat`? It is **not** a control verb: `parseGoalText` sees an ordinary condition,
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

## Cheat sheet — what to do if…

| You see | What it means | Do this |
|---|---|---|
| You typed `/goal …` and it says `Replacing this chat's goal: …` | You re-aimed the goal in the same chat; the old one was archived first. | Nothing, or `/goal revert` to bring the old one back. |
| You changed your mind after re-aiming — "use the older goal directions" | The chat's transcript still has the old directions; the goal record now can too. | `/goal revert` restores this chat's previous objective **and** its recorded proof. Repeat to walk further back. |
| You started a goal in another chat and it worked alongside the first | Correct — one goal per chat. | Nothing. |
| A control verb says `No goal set` while several goals are live | It refused to guess which chat you meant rather than touch another chat's goal. | Run `/goal status` to see this chat's id, then repeat with that id, e.g. `goal.mjs resume <id>`. |
| The goal went quiet after you reloaded **mid-turn** | The interrupted turn looked like a stop. | `node bridge/goal.mjs resume <your chat id>` (or `/goal resume`). It will tell you why it stopped. |
| The goal went quiet after you pressed **Stop** | That is respected on purpose; it will not nag you. | `/goal resume` when you want it back. |
| The goal is paused after several identical `not met` checks | The stall guard — it was not making progress. | Fix the blocker, then `/goal resume`. |
| You restarted the PC and reopened the chat | The goal is still active on disk. | Send a line in that chat; the goal continues from that turn. |
| You want the exact state | — | `/goal status` (condition, run time, checks, last judge note). |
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
    cannot turn `/goal revert` into a goal named "revert". `parseGoalText` adds
    `revert`.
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
  documents `/goal revert`.

Proof of the fixes (red before green): the probes are in the audit transcript; the
green results are the new proof **9/9**, the offline suite **97/97**, and the
undefined-name check **0 problems**.
