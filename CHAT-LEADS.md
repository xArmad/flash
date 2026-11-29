# Chats that found the Cursor checkpoint behavior

Already read. The findings are in `docs/CHANGES.md` and in `C:\Users\armad\tools\cursor-checkpoints`. Do not open these jsonl files on a build turn. Open one only to check a single string you cannot find in those notes.

The code in `C:\Users\armad\tools\cursor-checkpoints` is the result. The chats below are how it was found.

`C:\Users\armad\tools\cursor-checkpoints\CHANGES.md` is the written log those chats left behind. Read it beside the transcripts. It is reverse-chronological and starts at the August hardening, so the July discovery is the parent transcript below, not the top of CHANGES.

## Read this one first

`C:\Users\armad\.cursor\projects\c-Users-armad-Documents-blooup\agent-transcripts\eb9a44d7-31ed-4793-961e-5952ab655408\eb9a44d7-31ed-4793-961e-5952ab655408.jsonl`

Started 14 July 2026 in the blooup window. About 2.9 MB. This is the discovery.

The owner's opening asks, in order:

1. Revert arrows seemed limited to the last 3 or 4 prompts. Going further meant typing a prompt that erased everything below.
2. Screenshot: only the newest messages show the arrow on the right.
3. Reload Window did nothing. It keeps happening.
4. Build a fix. An extension, or inject into Cursor. This PC, this IDE. Stop guessing.
5. Quit Cursor and fix the buttons.
6. The patch brought a lot of arrows back. The very old ones were still missing. Keep looking.
7. One message in the Homepage animation review chat. Is it a limit, or did something go wrong? Composer `db832fbf-1e5d-4307-80e0-883b0d4f9eed`.
8. Those restores went stale as the chat grew. They had arrows before.
9. Relink every prompt, every chat, every project. Not ten rows in one chat.
10. Keep it running. A manual backfill is not enough.
11. Cursor is rarely closed. A 5 second crash must not write. Closing and reopening during the wait must not write.

What that chat established, by reading the installed workbench and the live database, not by guessing:

- The rows were never deleted. A long design chat had on the order of 100 human turns with `checkpointId` and real file snapshots, and thousands of messages.
- The arrow is a UI gate in `workbench.desktop.main.js` and `workbench.glass.main.js`: later bubbles are walked in memory, and `if (!bubble) break` aborts the scan. Old bubbles are not hydrated, so the icon vanishes. New ones stay hot, so they still show.
- File bytes are `checkpointId:{composerId}:{id}` plus `ofsContent:{composer}:{uri}` and `originalModelDiffWrtV0` / `activeInlineDiffs.newTextDiffWrtV0`.
- After a rewrite, the snapshot row can remain while the human bubble loses `checkpointId`. Relink uses SQLite rowid near that bubble, not "any orphan in the chat."
- Writing `state.vscdb` while Cursor is open is unsafe. The watcher waits until Cursor has stayed closed.

The subagent dives for that chat are in:

`C:\Users\armad\.cursor\projects\c-Users-armad-Documents-blooup\agent-transcripts\eb9a44d7-31ed-4793-961e-5952ab655408\subagents\`

Those are the workbench searches. Read them when the parent turn says it is pulling a string out of `workbench.desktop.main.js`.

The rest of that same parent file, after the discovery, is the tray app, the repair window, the "do not kill every Cursor when a PowerShell is closed" failure, the blank tray menu, and the owner repeating: find risks, verify, do not invent new bugs. Read those turns before you write a watcher or a proxy that kills `Cursor.exe`. The owner has already been burned by that.

## After a Cursor update

`C:\Users\armad\.cursor\projects\c-Users-armad-tools-cursor-checkpoints\agent-transcripts\850d0e25-20f5-4435-ad95-96386c404a60\850d0e25-20f5-4435-ad95-96386c404a60.jsonl`

8 August 2026. The tool's own window. Shorter.

The owner said the UI patch died after an update, then:

- The restore came back, but a full scan of every composer was too slow. Do not "fix" that by deleting chats.
- Verbatim: never delete chats, or anything related to Cursor data.
- An update must not mean the procedure is thrown away. Retarget until the structure actually does not match.
- Do not leave the install looking corrupt.
- The checkpoint app must pick up edits without the owner reopening it.

That is why `patch_restore_discover.py`, `product_checksums.py`, and the never-delete rule exist. The reasoning is in this transcript.

## Same patch method, used to drive Cursor's chat

These are Studio Mirror sessions. Most of the text is Roblox. Search them. Do not read them as if every line is about Cursor.

`C:\Users\armad\.cursor\projects\c-Users-armad-Documents-robloxwithmcp\agent-transcripts\65dd927c-0c8b-4bdf-9738-fb562cea4c46\65dd927c-0c8b-4bdf-9738-fb562cea4c46.jsonl`

Search for `cursor restore does nothing` and `undo checkpoint`. The owner wanted Cursor's revert to be a stack: each revert is itself a point you can undo. A rewind click that does nothing is a separate bug from a missing arrow.

`C:\Users\armad\.cursor\projects\c-Users-armad-Documents-robloxwithmcp\agent-transcripts\283e4eb9-755e-4300-9b22-792b8ed6ab3e\283e4eb9-755e-4300-9b22-792b8ed6ab3e.jsonl`

Large. Search for `cursor-checkpoints` and `without having to focus`. The owner told that chat to inject into Cursor the same way the checkpoint tool does, to send a prompt into the right window without stealing focus, and to keep a real Cursor chat so the built-in revert still exists. `patch_chat_open_autosubmit.py` comes out of that line of thought.

`C:\Users\armad\.cursor\projects\c-Users-armad-Documents-robloxwithmcp\agent-transcripts\8593b70c-f134-43be-8afa-a5ecbe884a26\8593b70c-f134-43be-8afa-a5ecbe884a26.jsonl`

24 July 2026. Short. The owner points at `C:\Users\armad\tools\cursor-checkpoints` and says to inject if that is what it takes. `CHANGES.md` dates the Create Chat skip-dialog patch to this day. Read this transcript next to `patch_deeplink_confirm.py`.

## How to use them

When a Cursor behavior is unclear, find the turn in these files where it was pinned to a string in the workbench or a row in `state.vscdb`. Copy that method: read the installed file, query one key, then write code. Do not replace that method with a guess from `cursor-byok` or `CCursor`.

Do not delete these transcripts. Do not delete the tool. Do not delete Cursor's database.
