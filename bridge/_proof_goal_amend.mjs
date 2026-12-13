#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The owner runs a goal, then sends ordinary messages that broaden it ("also
 * explore X, don't assume Y"). These pin what that does to the goal and to the
 * judge, and what an explicit amendment does instead.
 *
 *   A1  `amend` appends to the goal and never replaces the condition
 *   A2  a second amend appends after the first, in order
 *   A3  the judge prompt carries the ORIGINAL condition plus the amendments,
 *       labelled as later-added scope, and says only original AND all of it is met
 *   A4  the no-transcript path (evidenceText) carries them too, end to end
 *   A5  `goal.mjs status` shows how many there are and the newest one
 *   A6  another chat's goal can never be amended
 *   A7  no goal in the chat is a clear no-op that creates nothing
 *   A8  amendments survive a reload (a fresh process reads them off disk)
 *   A9  the list is capped, newest kept
 *   A10 through the command path `amend <text>` amends instead of replacing
 *   A11 the record keeps them through a revert, a new goal starts with none,
 *       and the follow-up turn tells the worker the added scope
 *   A12 an ordinary broadening message does not amend the goal by itself
 *   A13 after a couple of turns that wording is gone from what the judge reads
 *
 * Usage: node bridge/_proof_goal_amend.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-amend-proof-"));
const CLI = path.join(HERE, "goal.mjs");
const CHAT_A = "aaaaaaaa-2222-3333-4444-555555555555";
const CHAT_B = "bbbbbbbb-2222-3333-4444-555555555555";
const WS = "C:/proj";

// A sandbox store and no real chat identity: this proof must never read or write
// the owner's live goal.
delete process.env.CURSOR_CONVERSATION_ID;
delete process.env.FLASH_GOAL_CONVERSATION;
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");

const g = await import("./goal.mjs");
const { runOnce } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A fresh store per scenario, so one case can never explain another's result. */
const fresh = (tag) => {
  const dir = fs.mkdtempSync(path.join(box, `${tag}-`));
  process.env.FLASH_GOAL_DIR = path.join(dir, "goals");
  process.env.FLASH_GOAL_CHECKS_DIR = path.join(dir, "checks");
  return dir;
};
const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], {
  encoding: "utf8",
  timeout: 60000,
  env: { ...process.env, CURSOR_CONVERSATION_ID: "", FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR, FLASH_GOAL_CHECKS_DIR: process.env.FLASH_GOAL_CHECKS_DIR, ...env },
});
/** What the agent runs from inside the chat: the exported id names the chat. */
const amend = (text, chat = CHAT_A) => cli(["amend", "pending", text], { CURSOR_CONVERSATION_ID: chat });

const ORIGINAL = "ship the parser with a green suite";
const EXTRA_ONE = "also explore the exporter path; do not assume the parser is the only entry";
const EXTRA_TWO = "and prove it on a cold cache";

/** A goal already running in CHAT_A, with one recorded proof. */
const startOld = (chat = CHAT_A, text = ORIGINAL) => {
  g.startGoal(chat, text, { global: true, bound: chat, workspace: WS });
  g.recordEvidence(chat, "parser suite 20/20 green");
};

/** A judge that records the prompt it was given, then answers "not met". */
const captureJudge = (file) => {
  const judge = path.join(box, `judge-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(
    judge,
    `import fs from "node:fs";let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(file)}, s);process.stdout.write('{"met": false, "reason": "seen"}');});\n`,
    "utf8",
  );
  return [process.execPath, judge];
};

check("A1 amend appends to the goal and never replaces the condition", () => {
  fresh("a1");
  startOld();
  const res = amend(EXTRA_ONE);
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /Scope added/i, `no confirmation: ${res.stdout}`);

  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.condition, ORIGINAL, "the original objective was replaced");
  assert.ok(Array.isArray(goal.amendments), "the record has no amendments list");
  assert.equal(goal.amendments.length, 1, `expected one amendment, found ${goal.amendments.length}`);
  assert.equal(goal.amendments[0].text, EXTRA_ONE, "the amendment text was not stored as given");
  assert.ok(Number(goal.amendments[0].at) > 0, "the amendment was not timestamped");
  assert.match(goal.evidence, /20\/20/, "amending lost the recorded evidence");
});

check("A2 a second amend appends after the first, in order", () => {
  const res = amend(EXTRA_TWO);
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}${res.stderr}`);
  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.condition, ORIGINAL, "the original objective was replaced");
  assert.deepEqual(goal.amendments.map((a) => a.text), [EXTRA_ONE, EXTRA_TWO], "the amendments are not both kept in order");
});

check("A3 the judge prompt carries the original and the added scope, and demands both", () => {
  const goal = g.readGoal(CHAT_A);
  const prompt = g.evaluatorPrompt(goal, "parser suite 20/20 green; exporter not touched yet");
  // The original stays the condition, exactly as the owner wrote it.
  assert.match(prompt, /CONDITION:\nship the parser with a green suite/, "the judge was not given the original objective");
  // The additions are present and labelled as scope the owner added later.
  assert.match(prompt, /ADDITIONAL SCOPE/i, "the judge was not told there is added scope");
  assert.match(prompt, new RegExp(`ADDITIONAL SCOPE[\\s\\S]*${EXTRA_ONE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the first amendment is not in the prompt");
  assert.match(prompt, new RegExp(EXTRA_TWO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the second amendment is not in the prompt");
  // And the prompt says both are required, and the additions never replace the original.
  assert.match(prompt, /met=true only when the ORIGINAL objective AND every item/i, "the judge is not told both must hold");
  assert.match(prompt, /replace, narrow or excuse the original objective/i, "the judge is not told the additions cannot replace the original");
  // The additions are outside the CONDITION block: the condition is still just the original.
  const conditionBlock = prompt.split("CONDITION:")[1].split("ADDITIONAL SCOPE")[0];
  assert.equal(conditionBlock.trim(), ORIGINAL, `the condition block was rewritten: ${JSON.stringify(conditionBlock)}`);
});

check("A4 the no-transcript path carries the added scope end to end", () => {
  const goal = g.readGoal(CHAT_A);
  const blind = g.evidenceText(goal);
  assert.match(blind, /ship the parser with a green suite/, "the objective is missing from the fallback evidence");
  assert.match(blind, new RegExp(EXTRA_ONE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the fallback evidence has no added scope");
  assert.match(blind, /every item of the added scope/i, "the fallback evidence does not require the added scope");

  // Driven exactly as a stop with no turn text reaches the judge.
  const captured = path.join(box, "judge-a4.txt");
  const out = runOnce({
    conversationId: CHAT_A,
    payload: { status: "success", generation_id: "gen-a4", workspace_roots: [WS] },
    judgeCmd: captureJudge(captured),
  });
  assert.match(out.followup_message, /Continue working toward the active thread goal/);
  const seen = fs.readFileSync(captured, "utf8");
  assert.match(seen, /CONDITION:\nship the parser with a green suite/, "the judge lost the objective with no transcript");
  assert.match(seen, new RegExp(EXTRA_ONE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the judge never saw the added scope");
  assert.match(seen, /ADDED LATER BY THE OWNER/, "the fallback text does not say when the scope was added");
  assert.match(seen, /every item/i, "the judge was not told the added scope is required");
});

check("A5 status shows how many amendments there are and the newest", () => {
  const res = cli(["status", CHAT_A]);
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /2 amendments/i, `status does not show the count: ${res.stdout}`);
  assert.match(res.stdout, new RegExp(`newest: ${EXTRA_TWO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), `status does not show the newest: ${res.stdout}`);
  assert.match(res.stdout, new RegExp(`Goal active: ${ORIGINAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "status no longer shows the original objective");
});

check("A6 another chat's goal can never be amended", () => {
  // An explicit other chat id that has no goal: nothing happens anywhere.
  const other = cli(["amend", CHAT_B, "hijack B"]);
  assert.equal(other.status, 0, `exit ${other.status}: ${other.stdout}`);
  assert.match(other.stdout, /no goal/i, `it did not refuse: ${other.stdout}`);
  assert.equal(g.readGoal(CHAT_A).amendments.length, 2, "chat A was changed by a call naming chat B");
  assert.equal(g.readGoal(CHAT_B), null, "a goal was created in chat B");

  // A bare `pending` from a chat that owns nothing, while chat A's bound goal is
  // the only goal on the machine: the generic resolve would fall back to it, so
  // amend must not use that fallback.
  const blind = cli(["amend", "pending", "hijack via pending"], { CURSOR_CONVERSATION_ID: CHAT_B });
  assert.equal(blind.status, 0, `exit ${blind.status}: ${blind.stdout}`);
  assert.match(blind.stdout, /no goal/i, `it reached another chat's goal: ${blind.stdout}`);
  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.amendments.length, 2, "a bare pending from another chat amended chat A's goal");
  assert.ok(!goal.amendments.some((a) => /hijack/.test(a.text)), "another chat's text reached this goal");
});

check("A7 no goal in the chat is a clear no-op that creates nothing", () => {
  fresh("a7");
  const res = amend("widen something that does not exist");
  assert.equal(res.status, 0, `exit ${res.status}: ${res.stdout}`);
  assert.match(res.stdout, /No goal/i, `no explanation: ${res.stdout}`);
  assert.match(res.stdout, /goal/i, "it does not say how to start one");
  let files = [];
  try { files = fs.readdirSync(process.env.FLASH_GOAL_DIR).filter((n) => n.endsWith(".json")); } catch { /* none */ }
  assert.deepEqual(files, [], `the no-op created a file: ${files.join(",")}`);
  // And asking for the verb without the text says what is missing, changing nothing.
  const empty = cli(["amend", CHAT_A, ""]);
  assert.equal(empty.status, 0, `exit ${empty.status}: ${empty.stdout}`);
  assert.match(empty.stdout, /scope|text|condition/i, `no guidance for a missing argument: ${empty.stdout}`);
});

check("A8 amendments survive a reload, and a later amend appends on top", () => {
  fresh("a8");
  startOld();
  assert.equal(amend(EXTRA_ONE).status, 0);
  // A fresh process: nothing in memory, everything off disk.
  const status = cli(["status", CHAT_A, "--json"]);
  assert.equal(status.status, 0, status.stdout);
  const row = JSON.parse(status.stdout);
  assert.equal(row.condition, ORIGINAL, "the reloaded record lost the original objective");
  assert.deepEqual((row.amendments || []).map((a) => a.text), [EXTRA_ONE], "the reloaded record lost the amendment");

  const second = amend(EXTRA_TWO);
  assert.equal(second.status, 0, second.stdout);
  const after = JSON.parse(cli(["status", CHAT_A, "--json"]).stdout);
  assert.deepEqual(after.amendments.map((a) => a.text), [EXTRA_ONE, EXTRA_TWO], "the second amend did not append after the reload");
});

check("A9 the list is capped by REFUSING, and nothing already kept is ever pruned", () => {
  fresh("a9");
  startOld();
  const total = g.MAX_AMENDMENTS + 3;
  // The first MAX_AMENDMENTS are accepted; the rest are refused. This check used to
  // assert the OPPOSITE - that the newest three were kept and the oldest pruned - which
  // meant the 11th amendment silently DELETED the 1st, and the judge stopped requiring
  // scope the owner had asked for. Silent pruning is the failure, not the feature.
  let accepted = 0;
  let refused = 0;
  for (let i = 1; i <= total; i += 1) {
    const res = amend(`scope item ${i}`);
    assert.equal(res.status, 0, `amend ${i} exited ${res.status}: ${res.stdout}`);
    if (/Not added/i.test(String(res.stdout))) refused += 1;
    else accepted += 1;
  }
  assert.equal(accepted, g.MAX_AMENDMENTS, `expected ${g.MAX_AMENDMENTS} accepted, found ${accepted}`);
  assert.equal(refused, 3, `expected 3 refusals past the cap, found ${refused}`);
  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.condition, ORIGINAL, "the cap run replaced the objective");
  assert.equal(goal.amendments.length, g.MAX_AMENDMENTS, `expected ${g.MAX_AMENDMENTS} kept, found ${goal.amendments.length}`);
  // The whole point: the first scope the owner gave is STILL there.
  assert.equal(goal.amendments[0].text, "scope item 1", "the oldest amendment was pruned - silent scope loss");
  assert.equal(goal.amendments.at(-1).text, `scope item ${g.MAX_AMENDMENTS}`, "the last accepted amendment is missing");
});

check("A10 through the command path, amend amends instead of replacing", () => {
  fresh("a10");
  startOld();
  // An agent that habitually reaches for `set-any` must not lose the objective.
  const viaSet = cli(["set-any", "pending", `amend ${EXTRA_ONE}`], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(viaSet.status, 0, `exit ${viaSet.status}: ${viaSet.stdout}`);
  assert.doesNotMatch(viaSet.stdout, /Replacing this chat's goal/, `set-any replaced the goal: ${viaSet.stdout}`);
  const goal = g.readGoal(CHAT_A);
  assert.equal(goal.condition, ORIGINAL, "the objective was replaced through set-any");
  assert.deepEqual(goal.amendments.map((a) => a.text), [EXTRA_ONE], "the amendment did not reach the goal");

  // A bare word is the verb, as with clear/revert, and says what it needs.
  const bare = cli(["set-any", "pending", "amend"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(bare.status, 0, bare.stdout);
  assert.match(bare.stdout, /scope|text/i, `a bare amend did not explain itself: ${bare.stdout}`);
  assert.equal(g.readGoal(CHAT_A).condition, ORIGINAL, "a bare amend started a new goal");

  // The grammar the command text uses.
  assert.deepEqual(g.parseGoalText(`/goal amend ${EXTRA_TWO}`), { type: "amend", text: EXTRA_TWO });
  assert.deepEqual(g.parseGoalText("/goal amend"), { type: "amend", text: "" });
  // A sentence that merely contains the word is still a condition.
  assert.deepEqual(g.parseGoalText("/goal amend the migration by hand"), { type: "amend", text: "the migration by hand" });
  assert.deepEqual(g.parseGoalText("/goal all tests pass"), { type: "set", condition: "all tests pass" });
});

check("A11 a revert keeps them, a new goal starts with none, and the worker is told", () => {
  // The amendments belong to the objective, so restoring an objective restores them.
  fresh("a11");
  startOld();
  assert.equal(amend(EXTRA_ONE).status, 0);
  const reaim = cli(["set-any", "pending", "NEW DIRECTION: ship the exporter"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(reaim.status, 0, reaim.stdout);
  assert.deepEqual((g.readGoal(CHAT_A).amendments || []), [], "the new direction inherited the old scope");
  const back = cli(["revert", "pending"], { CURSOR_CONVERSATION_ID: CHAT_A });
  assert.equal(back.status, 0, back.stdout);
  const restored = g.readGoal(CHAT_A);
  assert.equal(restored.condition, ORIGINAL, "the revert did not restore the objective");
  assert.deepEqual((restored.amendments || []).map((a) => a.text), [EXTRA_ONE], "the revert lost the objective's added scope");

  // The goal's own next turn tells the worker what was added: otherwise it keeps
  // working the original objective while the judge requires more.
  const turn = g.followupFor(restored);
  assert.match(turn, /additional_scope/i, "the follow-up turn does not mention the added scope");
  assert.match(turn, new RegExp(EXTRA_ONE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the follow-up turn does not carry the added scope");
  assert.match(turn, new RegExp(ORIGINAL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the follow-up turn lost the objective");

  // A brand-new goal is clean, so an old chat's scope cannot leak into it.
  const clean = g.startGoal(CHAT_A, "a different objective", { bound: CHAT_A, workspace: WS });
  assert.equal((clean.amendments || []).length, 0, "a new goal started with an old goal's amendments");
});

check("A12 an ordinary broadening message does not amend the goal by itself", () => {
  fresh("a12");
  startOld();
  const captured = path.join(box, "judge-a12.txt");
  const out = runOnce({
    conversationId: CHAT_A,
    payload: {
      status: "success",
      generation_id: "gen-a12",
      workspace_roots: [WS],
      transcript: "[user] also explore the exporter path, don't assume the parser is the only entry\n[assistant] parser suite 20/20 green.",
    },
    judgeCmd: captureJudge(captured),
  });
  assert.match(out.followup_message, /Continue working toward/);
  const goal = g.readGoal(CHAT_A);
  // The chat was widened in words, not in the record: no writer turns a user
  // message into scope. That is exactly why `amend` exists.
  assert.equal(goal.condition, ORIGINAL, "an ordinary message rewrote the objective");
  assert.deepEqual(goal.amendments, [], "an ordinary message amended the goal by itself");
  const seen = fs.readFileSync(captured, "utf8");
  assert.doesNotMatch(seen, /ADDITIONAL SCOPE/, "the judge was told of scope nobody recorded");
});

check("A13 after a couple of turns the wording is gone from what the judge reads", () => {
  fresh("a13");
  startOld();
  // Cursor's transcript: complete turns split at `turn_ended`, and the judge is
  // given only the newest ones. A broadening sentence in an older turn therefore
  // stops reaching the judge at all - the reason the record must hold it.
  const dir = fs.mkdtempSync(path.join(box, "transcript-"));
  const file = path.join(dir, "chat.jsonl");
  const row = (text) => JSON.stringify({ role: "user", message: { content: [{ type: "text", text }] } });
  const end = JSON.stringify({ type: "turn_ended", status: "success" });
  const lines = [
    row("BROADEN-MARKER also explore the exporter path"), end,
    row("turn two"), end,
    row("turn three"), end,
    row("NEWEST-MARKER the parser suite is green"), end,
  ];
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  const captured = path.join(box, "judge-a13.txt");
  runOnce({
    conversationId: CHAT_A,
    payload: { status: "success", generation_id: "gen-a13", workspace_roots: [WS], transcript_path: file },
    judgeCmd: captureJudge(captured),
  });
  const seen = fs.readFileSync(captured, "utf8");
  assert.match(seen, /NEWEST-MARKER/, `the judge did not get the newest turn: ${seen.slice(-400)}`);
  assert.doesNotMatch(seen, /BROADEN-MARKER/, "an older turn's wording still reached the judge");
  assert.doesNotMatch(seen, /ADDITIONAL SCOPE/, "the judge was told of scope nobody recorded");
  assert.equal(g.readGoal(CHAT_A).condition, ORIGINAL);
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal amend: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
