#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The four failures the owner hit in one session, each fixed and pinned:
 *
 * A  the goal went idle when the agent said "now updating the audit, then running
 *    the checks" - the waiting guard read its OWN next step as external work
 * B  the pasted master prompt was stored as `path:MASTER-Prompt.MD:L1-L4797`, a
 *    CITATION not a condition, so the judge had no objective and improvised
 * C  the agent amended the goal with a SUMMARY that introduced "Part 35" - words the
 *    owner never said - and the judge then held the owner to them. (The judge is not
 *    poisoned by the transcript; the amendment IS the prompt, and the agent wrote it.)
 * D  a repeated "waiting" skip silenced the goal for 45 minutes, because a skip means
 *    no new turn, so the hook never re-evaluated
 *
 * Usage: node bridge/_proof_goal_idle_and_citation.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-idle-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");
process.env.FLASH_GOAL_ROOT = box;
const g = await import("./goal.mjs");
const h = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("A the agent's own next step is not waiting", () => {
  for (const t of [
    "Now updating the audit and state, then running the checks.",
    "Now I'll update the audit, then run the suite.",
    "I've updated the docs; next I'm running the parser tests.",
    "About to run the full suite now.",
  ]) {
    assert.equal(h.waitingForBackground(t), "", `its own next step was treated as waiting: ${t}`);
  }
  // Genuine waiting must still be recognised.
  for (const t of [
    "The build is still running in the background.",
    "The subagents will report back when they finish.",
    "I'll continue after the fan-out lands.",
  ]) {
    assert.ok(h.waitingForBackground(t), `genuine waiting was missed: ${t}`);
  }
});

check("B a pasted citation becomes a real condition", () => {
  const doc = path.join(box, "MASTER-Prompt.MD");
  fs.writeFileSync(doc, ["# MASTER", "Requirement one.", "Requirement two.", "# PART 35", "Acceptance X."].join("\n"), "utf8");
  const cite = `${doc}:L1-L5`;
  assert.ok(g.citationTarget(cite), "the citation was not detected");
  const r = g.resolveCitation(cite);
  assert.ok(r, "the citation was not resolved");
  assert.match(r.condition, /Requirement one/, "the document body is missing from the condition");
  assert.match(r.condition, /Acceptance X/, "the tail of the document is missing");
  assert.match(r.condition, /MASTER-Prompt\.MD/, "the condition does not name the document");
  // Plain prose is never treated as a citation.
  assert.equal(g.citationTarget("the suite passes twice in a row"), null, "prose was mistaken for a citation");
  // startGoal stores the resolved text, not the pointer.
  g.startGoal("cite-chat", cite, { global: true });
  const stored = g.readGoal("cite-chat").condition;
  assert.match(stored, /Requirement one/, "startGoal stored the pointer instead of the content");
});

check("B2 an unreadable citation falls back to the owner's text, never invents one", () => {
  const missing = path.join(box, "no-such-file-xyz.md");
  assert.equal(g.resolveCitation(`${missing}:L1-L10`), null, "it invented content for a missing file");
});

check("C an agent's paraphrased amendment is marked, the owner's words are not", () => {
  const goal = { condition: "Complete the work specified in MASTER-Prompt.MD. All requirements must be met." };
  const agentSummary = "Zero human interference: continue autonomously to the Part 35 acceptance criteria";
  const ownerWords = "I will be at school, so keep going on your own and research everything with real sources";
  assert.ok(g.looksParaphrased(agentSummary, goal).includes("document-section"), "the injected section reference was not detected");
  assert.deepEqual(g.looksParaphrased(ownerWords, goal), [], `the owner's own words were flagged: ${g.looksParaphrased(ownerWords, goal)}`);
  // The judge is told about it, so it cannot hold the owner to an invented part.
  const prompt = g.evaluatorPrompt({ ...goal, amendments: [{ at: 0, text: agentSummary }] }, "work done");
  assert.match(prompt, /AGENT's summary/, "the judge was not warned about the second-hand amendment");
  assert.match(prompt, /do not require a specific numbered part/, "the judge was not told to ignore an invented section");
});

check("D a repeated waiting skip escalates instead of going silent forever", () => {
  const chat = "d-chat";
  g.startGoal(chat, "an objective", { global: true, workspace: "C:\\proj\\d" });
  g.bindGoal(chat);
  const waitingText = "The build is still running in the background.";
  const payload = { status: "success", transcript: waitingText, generation_id: "g1", workspace_roots: ["C:\\proj\\d"] };
  const judge = [process.execPath, "-e", 'process.stdout.write(JSON.stringify({met:false,reason:"no"}))'];
  const outcomes = [];
  for (let i = 0; i < 3; i += 1) {
    outcomes.push(String(h.runOnce({ conversationId: chat, payload: { ...payload, generation_id: `g${i}` }, judgeCmd: judge })?.followup_message || ""));
  }
  assert.equal(outcomes[0], "", "the first waiting turn should stay quiet");
  assert.ok(outcomes[2].length > 50, `after ${h.WAITING_SKIP_LIMIT} repeated waits it should ask for a status report, got ${JSON.stringify(outcomes[2])}`);
  assert.match(outcomes[2], /Report your status/i, "the escalation does not ask for a status report");
  assert.equal(Number(g.readGoal(chat).waitingSkips || 0), 0, "the counter did not reset after escalating");
});

check("D2 a DIFFERENT waiting text does not escalate", () => {
  const chat = "d2-chat";
  g.startGoal(chat, "an objective", { global: true, workspace: "C:\\proj\\d2" });
  g.bindGoal(chat);
  const judge = [process.execPath, "-e", 'process.stdout.write(JSON.stringify({met:false,reason:"no"}))'];
  // More than the limit, each with genuinely different background work. None of them
  // may be interrupted: the escalation is for a chat stuck on the SAME line.
  const texts = [
    "The build is still running in the background.",
    "The deploy is still running in the background.",
    "The harvest is still running in the background.",
    "The indexer is still running in the background.",
    "The uploader is still running in the background.",
  ];
  for (const [i, t] of texts.entries()) {
    const out = h.runOnce({ conversationId: chat, payload: { status: "success", transcript: t, generation_id: `x${i}`, workspace_roots: ["C:\\proj\\d2"] }, judgeCmd: judge });
    assert.equal(String(out?.followup_message || ""), "", `new waiting work was interrupted (turn ${i}): ${t}`);
    assert.equal(Number(g.readGoal(chat).waitingSkips || 0), 1, `the streak did not reset on new waiting text (turn ${i}): ${t}`);
  }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal idle and citation: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
