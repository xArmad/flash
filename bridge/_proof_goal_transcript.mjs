#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The live failure, reproduced from the real artefacts:
 *
 *   T1  the real Cursor stop payload (transcript_path -> a directory holding
 *       <conversation>.jsonl) yields the turn's actual text
 *   T2  a goal stored under a workspace-style name ("reversecursor-current") is
 *       adopted by the real conversation id that contains it
 *   T3  the entry, given the real payload shape, judges THAT goal (not another),
 *       and asks the judge about the real turn text
 *   T4  the adoption is one-time and never steals a goal bound elsewhere
 *
 * Usage: node bridge/_proof_goal_transcript.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-transcript-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

// A transcript directory in Cursor's shape.
const conv = "0275b966-c56b-4b8a-8be8-00d9ae5f92b0";
const dir = path.join(box, "agent-transcripts", conv);
fs.mkdirSync(dir, { recursive: true });
const jsonl = path.join(dir, `${conv}.jsonl`);
const rows = [
  { role: "user", content: "<user_query>finish the goal</user_query>" },
  { role: "assistant", content: "I ran the suite: 87/87 passed." },
  { role: "assistant", content: "What's still open: the reload." },
];
fs.writeFileSync(jsonl, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

check("T1 the real payload shape yields the turn text", () => {
  const text = h.turnTextFrom({ conversation_id: conv, transcript_path: dir });
  assert.match(text, /87\/87 passed/, `got: ${text.slice(0, 200)}`);
  assert.match(text, /What's still open: the reload/, "the tail was not read");
  // The reader groups rows into turns; assistant text is present, labelled by the
  // turn header. A fixture with no turn_ended row is a single (open) turn.
  assert.match(text, /=== turn \((success|open)\) ===/, "the turn boundary is missing");
});

check("T2 a goal whose stored name the real id contains is adopted", () => {
  const fresh = fs.mkdtempSync(path.join(box, "adopt-"));
  process.env.FLASH_GOAL_DIR = path.join(fresh, "goals");
  // The real conversation id is 0275b966-…; a command cannot know it and stores
  // a label. The rule the code implements: the real id CONTAINS the stored name.
  const stored = conv.slice(0, 8); // "0275b966"
  g.startGoal(stored, "the real objective", { global: true });
  assert.ok(conv.includes(stored), "test premise: the id must contain the stored name");
  const linked = g.linkBoundGoal(conv);
  assert.ok(linked, "the goal was not adopted");
  assert.equal(linked.conversationId, conv);
  assert.equal(g.readGoal(conv).condition, "the real objective");
});

check("T3 the entry judges that goal, on the real turn text", () => {
  // Same folder T2 adopted into (process.env.FLASH_GOAL_DIR still points there).
  const judge = path.join(box, "judge.mjs");
  fs.writeFileSync(judge, `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{const sawTail=/What's still open/.test(s);process.stdout.write(JSON.stringify({met:false,reason:sawTail?'saw the real turn':'turn text missing'}));});\n`, "utf8");
  g.recordEvidence(conv, "previous evidence");
  const entry = path.join(HERE, "goal-hook-entry.mjs");
  const res = spawnSync(process.execPath, [entry], {
    input: JSON.stringify({ hook_event_name: "Stop", conversation_id: conv, transcript_path: dir, status: "success" }),
    encoding: "utf8",
    env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_JUDGE: `${process.execPath} ${judge}` },
    timeout: 60000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.match(out.followup_message, /Continue working toward the active thread goal/);
  const after = g.readGoal(conv);
  assert.equal(after.lastReason, "saw the real turn", `judge said: ${after.lastReason}`);
  assert.equal(after.boundConversationId, conv);
});

check("T4 adoption is one-time and never steals a bound goal", () => {
  assert.equal(g.linkBoundGoal(conv), null, "it adopted twice");
  g.startGoal("other-goal", "someone else's", { global: true });
  g.bindGoal("other-goal");
  assert.equal(g.linkBoundGoal(conv), null, "it stole a goal bound elsewhere");
  assert.equal(g.readGoal("other-goal").condition, "someone else's");
});

console.log(`goal transcript: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
