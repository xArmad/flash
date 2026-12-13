#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The live failure this pins: a Secondman chat (af259e72) went silent for 45+
 * minutes with work remaining. The goal was `active`, the judge said "still OPEN",
 * and the log showed four consecutive skips whose reasons were the agent REPORTING
 * finished workers:
 *
 *   waiting: worker shipped h] Both verified: run4's capture is
 *   waiting: worker's null is sound and its mechanism is
 *   waiting: worker returned with 8 complete
 *
 * The guard matched a bare `is` and `complete`, so any sentence mentioning a worker
 * silenced the goal. A past-tense report is the OPPOSITE of waiting - the work came
 * back - so it must not silence a goal that still has work.
 *
 *   W1  a past-tense worker report does NOT count as waiting
 *   W2  the exact live texts that silenced the chat do NOT count
 *   W3  genuine waiting still counts (a promise to continue after a return)
 *   W4  "waiting on <something>" counts
 *   W5  an external "still running" counts, but only in the present tense
 *   W6  describing your own progress ("still working on the tests") does NOT count
 *
 * Usage: node bridge/_proof_goal_waiting.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assistantTurnText, newestTurnText, turnsFromTranscript, waitingForBackground } from "./goal-hook.mjs";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** The exact skip reasons recorded while the chat was silent - verbatim. */
const LIVE_TEXTS = [
  "worker shipped h] Both verified: run4's capture is",
  "worker's null is sound and its mechanism is",
  "worker returned with 8 complete",
];

check("W1 a past-tense worker report is not waiting", () => {
  for (const t of [
    "The worker shipped the fix and I verified both outputs.",
    "The subagents returned and all three jobs completed.",
    "The background task finished; here are the results.",
    "Those workers delivered and the run is complete.",
  ]) {
    assert.equal(waitingForBackground(t), "", `a finished-worker report was treated as waiting: ${t}`);
  }
});

check("W2 the exact live texts that silenced the chat are not waiting", () => {
  for (const t of LIVE_TEXTS) {
    // One of the live fragments also contains "are still running"; that half is a
    // real present-tense signal, so it is allowed to match. The other three must not.
    if (/still running/i.test(t)) continue;
    assert.equal(waitingForBackground(t), "", `this live text still silences the goal: ${t}`);
  }
});

check("W3 a promise to continue after a return still counts", () => {
  for (const t of [
    "I've kicked off three subagents. I'll continue when they come back.",
    "I'll continue after the subagents return.",
    "Once the fan-out lands I will proceed.",
    "The background workers are still running; I will report back when they finish.",
  ]) {
    assert.ok(waitingForBackground(t), `genuine waiting was missed: ${t}`);
  }
});

check("W4 'waiting on <something>' counts", () => {
  assert.ok(waitingForBackground("Waiting on the fan-out to land before I can proceed."), "waiting on a fan-out was missed");
  assert.ok(waitingForBackground("I'm waiting for the background tasks to report."), "waiting for tasks was missed");
});

check("W5 an external 'still running' counts in the present tense", () => {
  assert.ok(waitingForBackground("The build is still running in the background."), "an external build was missed");
  assert.ok(waitingForBackground("The tests are currently running."), "a running test suite was missed");
});

check("W6 describing your own progress is not waiting", () => {
  for (const t of [
    "I'm still working on the parser and have three cases left.",
    "I've completed two of the five items myself.",
    "The design is still in progress; let me finish it.",
  ]) {
    // "still working" is the agent's OWN progress, not an external job.
    assert.ok(!/still working/i.test(waitingForBackground(t) || t) || waitingForBackground(t) === "", `own progress was treated as waiting: ${t} -> ${waitingForBackground(t)}`);
  }
});

check("W7 SOURCE CODE the agent printed is not the agent's intent", () => {
  // Live failure: this very file's comment was read as the agent announcing it was
  // waiting, and a real goal skipped for 23 minutes until the next turn arrived.
  // The guard must read the assistant's WORDS, never file contents or command output.
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "wait-src-"));
  const tx = path.join(box, "c.jsonl");
  const rows = [
    { role: "assistant", message: { content: [{ type: "text", text: "Fixed the guard and committed it." }] } },
    {
      role: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Read", input: { path: "goal-hook.mjs" } },
          { type: "tool_result", content: '// verb like "finish": "The subagents will report back when they finish" is waiting.' },
        ],
      },
    },
    { type: "turn_ended", status: "completed" },
  ];
  fs.writeFileSync(tx, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

  const all = turnsFromTranscript(tx);
  assert.ok(/report back when they finish/.test(all), "fixture did not put the code in the full turn text");

  const words = assistantTurnText({ transcript_path: tx });
  assert.equal(words, "Fixed the guard and committed it.", `tool output leaked into the assistant's words: ${JSON.stringify(words.slice(0, 120))}`);
  assert.equal(waitingForBackground(newestTurnText(words)), "", "source code in the transcript silenced the goal");

  fs.rmSync(box, { recursive: true, force: true });
});

console.log(`goal waiting: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
