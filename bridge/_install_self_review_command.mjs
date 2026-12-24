#!/usr/bin/env node
/**
 * Install Flash's `/self-review` command, the way `/goal` and `/judge` are installed.
 *
 * The user sends it after a bigger change, and the agent that made the change
 * reviews it once. It is never sent automatically, and its answer starts with
 * the limits the work removed: in the trial behind it (docs/CHANGES.md 266) a
 * review found real faults and also cost protections. Not named `/review`,
 * because Cursor ships a `review` skill of its own.
 *
 *   node bridge/_install_self_review_command.mjs            install (user + this workspace)
 *   node bridge/_install_self_review_command.mjs --remove   remove the user-level copy
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installCommand, removeUserCommand } from "./cursor-command.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CONTENT = `---
name: self-review
description: Have the agent use its finished work the way you would, fix what it finds, and list every limit it removed or weakened
argument-hint: [what to review, if it is not the work in this chat]
---
The user wants finished work reviewed once, by you, before they accept it. If they
typed with this command what to review, review that. If they typed only the command, it
is everything you changed in this chat for the work you last reported as finished.
"The person" below is the user, and "the request" is what they asked for in their own
words.

If there is no finished work to review, say so in one sentence and change nothing.
The folder, limits and permissions the work had still apply. Try things out in a
sandbox: a temp folder, with fake accounts and providers, never the person's real data
or running programs.

1. Write the person's own example from the request as one line: the shortest thing they
   would naturally type or do, starting from the situation they described, with no extra
   step they did not mention. Do exactly that in a sandbox, and look at what really
   happened at the far end (what was called or stored), not at the message it printed.
   If a shorter and a longer way both come to mind, do the shorter one: a longer way that
   works does not answer for it. Then do the same for the other ways a person would
   naturally do it.

2. Go back over your own reasoning and your final message for this work, and over everything
   you noticed while reviewing it. List every place where you saw that someone could get a
   wrong result or read a wrong sentence and you left it, for any reason: it was already like that, something else behaves the same
   way, it is documented, the person can do another step first, it seemed rare, or a test
   seemed to require it.

3. Fix every item from 1 and 2 that a person can meet while using what was built. What the
   person asked for outranks an existing test. If a test demands a result that their words
   rule out, the test is wrong: change it to what they asked for. If their words do not
   rule it out, keep the test passing and fix everything it does not cover. A new
   instruction or note about a fault is not a fix: the short way itself has to give the
   right result. Add a check for each fix that fails without it.

4. Look at the whole change, from before the work started until now. List every limit,
   pause, refusal or deliberate silence that was removed or made weaker, including any
   that an old test protected. For each one, write what it protected the person from, and
   try exactly that case in a sandbox on the old code and on the new. The person asked for
   a result, not for that protection to go away: if the case is now worse, bring the
   protection back in a form that still gives them what they asked for, and add a check
   for it. A sentence that asks or warns is not a protection: it has to hold even when
   nobody follows the sentence.

5. Run the project's checks that cover the change again. Commit, push or publish only as
   far as the work itself was.

Your answer, in plain words and in this order, so the person can decide whether to accept
the work:

- **Limits removed or weakened**: every item from step 4, with what it protected them from
  and what happens in that case now. Name the ones you brought back too. Write "none" only
  after comparing the whole change.
- **Fixed**: what happened before and what happens now.
- **Tests changed**: which one, and which of the person's words decide it.
- **Left or not tested**: plainly, with the reason.

If you found nothing, say so and show what you ran.
`;

export function installSelfReviewCommand(options = {}) {
  return installCommand("self-review", CONTENT, { root: ROOT, ...options });
}

export function removeUserSelfReviewCommand(options = {}) {
  return removeUserCommand("self-review", options);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const result = process.argv.includes("--remove") ? removeUserSelfReviewCommand() : installSelfReviewCommand();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}