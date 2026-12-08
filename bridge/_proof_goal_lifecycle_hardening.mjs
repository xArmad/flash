#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The lifecycle/storage bugs the adversarial review found, each pinned so it
 * cannot come back. Every case drives goal.mjs (the module or the CLI) against a
 * sandbox store; none reads the owner's goals, the network or the live slot.
 *
 *   H1  a ".." (or ".") id cannot escape the store: clear() leaves the goal folder
 *       and every other chat's check history intact (it used to delete the store)
 *   H2  a write made while another writer holds the lock keeps the other writer's
 *       fields (recordSkip no longer clobbers a completion written meanwhile)
 *   H3  STALL_LIMIT=0 disables the stall guard instead of pausing on the first repeat
 *   H4  amend on a completed goal says so and changes nothing; a duplicate amendment
 *       is a no-op; a paused goal still accepts it
 *   H5  amend resets the stall streak, so the next identical "not met" does not
 *       instantly re-pause a goal the owner just widened
 *   H6  a finished goal stays recoverable through `revert`, and comes back finished
 *       (status + completedReason), not revived as active with its reason wiped
 *   H7  re-setting the same condition does not pile up identical archive entries,
 *       and a goal that shares a condition with an earlier one still archives the
 *       newer run (revert restores the newer proof)
 *   H8  two chats typing the same objective into the shared slot get a slot each
 *   H9  list / followup survive one malformed goal file instead of crashing
 *   H10 `--help` answers with usage and exit 0; a condition containing the word
 *       "--json" is kept verbatim and does not switch the output to JSON
 *   H11 `stall pending` resolves after adoption (no more "No goal set")
 *   H12 a too-short typed label cannot adopt an unrelated chat
 *   H13 a bare placeholder never reaches a goal bound to a real chat
 *   H14 an impossible-only verdict is accepted; a verdict with neither key is not
 *
 * Usage: node bridge/_proof_goal_lifecycle_hardening.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "goal.mjs");
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-hard-proof-"));
const CHAT = "aaaaaaaa-1111-2222-3333-444444444444";

// No real chat identity: this proof must never see the owner's live goal.
delete process.env.CURSOR_CONVERSATION_ID;
delete process.env.FLASH_GOAL_CONVERSATION;
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
process.env.FLASH_GOAL_CHECKS_DIR = path.join(box, "checks");

const g = await import("./goal.mjs");
const { runOnce } = await import("./goal-hook.mjs");

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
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

await check("H1 a '..' id cannot escape the store", () => {
  fresh("h1");
  // Another chat's history, which a path-escaping clear would delete.
  g.startGoal("good-chat", "cond");
  g.recordVerdict("good-chat", { met: false, reason: "x" });
  const otherHistory = path.join(process.env.FLASH_GOAL_CHECKS_DIR, "good-chat");
  assert.ok(fs.existsSync(otherHistory), "premise: the other chat has history");
  const goalsDir = process.env.FLASH_GOAL_DIR;

  g.startGoal("..", "a hostile id");
  // A dot-only id is hashed, so its stem is never ".." and its check folder is a
  // real subfolder of the store - not the store's parent.
  const stem = path.basename(g.goalFile(".."), ".json");
  assert.notEqual(stem, "..", "the '..' id still names the parent directory");
  g.clearGoal("..");

  assert.ok(fs.existsSync(goalsDir), "clearing a '..' id deleted the goal store");
  assert.ok(fs.existsSync(otherHistory), "clearing a '..' id deleted another chat's history");
  assert.equal(g.readGoal("good-chat").condition, "cond", "another chat's goal was disturbed");
});

await check("H2 a locked write keeps the other writer's completion", async () => {
  fresh("h2");
  g.startGoal(CHAT, "race objective", { global: true, bound: CHAT });
  const file = g.goalFile(CHAT);
  const lock = `${file}.lock`;
  const worker = path.join(box, "skip-worker.mjs");
  fs.writeFileSync(worker, `const g = await import(${JSON.stringify(`file:///${CLI.replace(/\\/g, "/")}`)});\ng.recordSkip(process.argv[2], "late skip");\n`, "utf8");

  // Hold the lock so the child's write must wait; while it waits, a verdict lands.
  fs.writeFileSync(lock, "424242", "utf8");
  const child = spawn(process.execPath, [worker, CHAT], { env: { ...process.env }, stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  await new Promise((r) => setTimeout(r, 400));
  const done = JSON.parse(fs.readFileSync(file, "utf8"));
  done.status = "completed";
  done.completedAt = Date.now();
  done.completedReason = "judge proved it";
  fs.writeFileSync(file, `${JSON.stringify(done, null, 2)}\n`, "utf8");
  await new Promise((r) => setTimeout(r, 1400));
  try { fs.rmSync(lock, { force: true }); } catch { /* the child may have consumed it */ }
  await exited;

  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(after.status, "completed", "the late skip reverted a completed goal to an earlier status");
  assert.equal(after.completedReason, "judge proved it", "the late skip erased the completion reason");
  assert.equal(after.skipReason, "late skip", "the skip was not recorded either");
});

await check("H3 STALL_LIMIT=0 disables the stall guard", () => {
  fresh("h3");
  const worker = path.join(box, "stall0-worker.mjs");
  fs.writeFileSync(worker, `
const g = await import(${JSON.stringify(`file:///${CLI.replace(/\\/g, "/")}`)});
g.startGoal("s", "cond");
g.recordEvidence("s", "same");
const a = g.recordVerdict("s", { met: false, reason: "x" }).status;
const b = g.recordVerdict("s", { met: false, reason: "x" }).status;
const c = g.recordVerdict("s", { met: false, reason: "x" }).status;
process.stdout.write(JSON.stringify({ limit: g.STALL_LIMIT, a, b, c }));
`, "utf8");
  const res = spawnSync(process.execPath, [worker], { encoding: "utf8", env: { ...process.env, FLASH_GOAL_STALL_LIMIT: "0" } });
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.limit, 0);
  assert.equal(out.a, "active", "0-limit paused on the first check");
  assert.equal(out.b, "active", "0-limit paused on the second check");
  assert.equal(out.c, "active", "0-limit still paused the goal");
});

await check("H4 amend refuses a finished goal and ignores a duplicate", () => {
  fresh("h4");
  g.startGoal(CHAT, "done thing", { global: true, bound: CHAT });
  g.recordVerdict(CHAT, { met: true, reason: "all green" });
  const finished = cli(["amend", "pending", "also clean up the docs"], { CURSOR_CONVERSATION_ID: CHAT });
  assert.equal(finished.status, 0, finished.stdout);
  assert.match(finished.stdout, /already completed/i, `a finished goal claimed scope was added: ${finished.stdout}`);
  assert.equal(g.readGoal(CHAT).amendments.length, 0, "a finished goal gained an amendment");
  assert.equal(g.readGoal(CHAT).status, "completed", "amending revived the goal");

  // A paused goal still accepts scope for its resume, and a duplicate changes nothing.
  fresh("h4b");
  g.startGoal(CHAT, "paused thing", { global: true, bound: CHAT });
  g.pauseGoal(CHAT);
  const first = cli(["amend", "pending", "extra scope"], { CURSOR_CONVERSATION_ID: CHAT });
  assert.match(first.stdout, /Scope added/i, first.stdout);
  const again = cli(["amend", "pending", "extra scope"], { CURSOR_CONVERSATION_ID: CHAT });
  assert.match(again.stdout, /already part of this chat's goal/i, `a duplicate amendment was stacked: ${again.stdout}`);
  assert.equal(g.readGoal(CHAT).amendments.length, 1, "the duplicate amendment was stored twice");
  assert.equal(g.readGoal(CHAT).status, "paused", "amending resumed a paused goal");
});

await check("H5 amend resets the stall streak", () => {
  fresh("h5");
  g.startGoal(CHAT, "stall objective", { global: true, bound: CHAT });
  g.recordEvidence(CHAT, "same evidence");
  g.recordVerdict(CHAT, { met: false, reason: "not met" });
  g.recordVerdict(CHAT, { met: false, reason: "not met" });
  assert.ok(g.readGoal(CHAT).noProgressCount > 0, "premise: a stall streak exists");
  cli(["amend", "pending", "a new requirement"], { CURSOR_CONVERSATION_ID: CHAT });
  assert.equal(g.readGoal(CHAT).noProgressCount, 0, "amend kept the old stall streak");
  const after = g.recordVerdict(CHAT, { met: false, reason: "not met" });
  assert.equal(after.status, "active", "the next check re-paused a goal the owner just widened");
});

await check("H6 revert brings a finished goal back finished", () => {
  fresh("h6");
  g.startGoal(CHAT, "finished objective", { global: true, bound: CHAT });
  g.recordVerdict(CHAT, { met: true, reason: "done" });
  // Replacing a finished goal archives it (so a revert can reach it at all).
  assert.equal(cli(["set", CHAT, "a new direction"]).status, 0);
  const res = cli(["revert", CHAT]);
  assert.equal(res.status, 0, res.stdout);
  const back = g.readGoal(CHAT);
  assert.equal(back.condition, "finished objective", "the finished goal was not restored");
  assert.equal(back.status, "completed", "the restored finished goal was revived as active");
  assert.equal(back.completedReason, "done", "the restored finished goal lost its completion reason");
});

await check("H7 replacement archives are neither doubled nor collapsed", () => {
  fresh("h7");
  // The same condition re-set repeatedly: re-setting is not a new direction, so it
  // must not pile up archive entries (which would push a genuine older goal out).
  g.startGoal("chat-a", "same objective", { global: true, bound: "chat-a" });
  cli(["set", "chat-a", "same objective"]);
  cli(["set", "chat-a", "same objective"]);
  cli(["set", "chat-a", "same objective"]);
  assert.ok(g.archivedGoals("chat-a").length <= 1, `identical re-sets piled up: ${g.archivedGoals("chat-a").length}`);
  assert.equal(g.readGoal("chat-a").condition, "same objective", "an identical re-set changed the objective");
  // A genuinely different direction still archives the goal it replaces.
  cli(["set", "chat-a", "the different objective"]);
  assert.equal(g.archivedGoals("chat-a").length, 1, "a real replacement did not archive the old goal");

  // A -> B -> A(new proof) -> B: the newest A must be archived, not skipped because
  // an older A shares its condition, or revert would restore the older proof.
  fresh("h7b");
  g.startGoal("chat-b", "A", { global: true, bound: "chat-b" });
  g.recordEvidence("chat-b", "A proof v1");
  g.startGoal("chat-b", "B", { global: true, bound: "chat-b" });
  g.startGoal("chat-b", "A", { global: true, bound: "chat-b" });
  g.recordEvidence("chat-b", "A proof v2");
  g.startGoal("chat-b", "B", { global: true, bound: "chat-b" });
  const restored = g.revertGoal("chat-b").restored;
  assert.equal(restored.condition, "A");
  assert.equal(restored.evidence, "A proof v2", "revert restored the older run's proof, not the newest");
});

await check("H8 two chats typing the same objective get a slot each", () => {
  fresh("h8");
  // Three chats, same objective, all before any adoption. Keyed on the condition
  // alone, the second and third collided on one `pending-<hash>` file.
  const first = cli(["set-any", "pending", "the identical objective"]);
  const second = cli(["set-any", "pending", "the identical objective"]);
  const third = cli(["set-any", "pending", "the identical objective"]);
  for (const res of [first, second, third]) assert.equal(res.status, 0, res.stdout);
  const files = fs.readdirSync(process.env.FLASH_GOAL_DIR).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 3, `identical goals overwrote each other: ${files.join(",")}`);
});

await check("H9 list and followup survive a malformed goal file", () => {
  fresh("h9");
  g.startGoal(CHAT, "a real goal", { global: true, bound: CHAT });
  fs.writeFileSync(path.join(process.env.FLASH_GOAL_DIR, "junk.json"), "{ not json", "utf8");
  const list = cli(["list"]);
  assert.equal(list.status, 0, `list crashed on a malformed file: ${list.stderr}`);
  assert.match(list.stdout, /a real goal/, "list dropped the real goal");
  const follow = cli(["followup", CHAT]);
  assert.equal(follow.status, 0, `followup crashed on a malformed file: ${follow.stderr}`);
  assert.match(follow.stdout, /Continue working/, "followup did not answer for the real goal");
});

await check("H10 --help answers; a condition may contain --json", () => {
  fresh("h10");
  for (const flag of ["--help", "-h", "help"]) {
    const res = cli([flag]);
    assert.equal(res.status, 0, `${flag} exited ${res.status}`);
    assert.match(res.stdout, /completion condition/, `${flag} printed no usage`);
    assert.doesNotMatch(res.stdout, /unknown command/, `${flag} was rejected as unknown`);
  }
  const set = cli(["set", CHAT, "make", "the", "--json", "output", "stable"]);
  assert.equal(set.status, 0, set.stdout);
  assert.match(set.stdout, /Goal active: make the --json output stable/, `the condition was rewritten: ${set.stdout}`);
  assert.equal(g.readGoal(CHAT).condition, "make the --json output stable");
});

await check("H11 stall resolves a placeholder after adoption", () => {
  fresh("h11");
  assert.equal(cli(["set-any", "pending", "a stall goal"]).status, 0);
  g.linkBoundGoal(CHAT, "");
  const res = cli(["stall", "pending"], { CURSOR_CONVERSATION_ID: CHAT });
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /Stall:/, `stall pending did not reach the adopted goal: ${res.stdout}`);
});

await check("H12 a short typed label cannot adopt an unrelated chat", () => {
  fresh("h12");
  g.startGoal("a", "a stray goal", { global: true });
  assert.equal(g.linkBoundGoal(CHAT, ""), null, "a one-letter label adopted an unrelated chat");
  assert.equal(g.readGoal(CHAT), null, "a goal was created in a chat it did not belong to");
  // A distinctive label still adopts (the normal typed-name path).
  fresh("h12b");
  g.startGoal("distinct-chat-label", "a named goal", { global: true });
  const adopted = g.linkBoundGoal(`aaaa-${"distinct-chat-label"}-0000-1111-222233334444`, "");
  assert.ok(adopted, "a distinctive typed label was not adopted");
});

await check("H13 a bare placeholder never reaches another chat's bound goal", () => {
  fresh("h13");
  // Two chats with their own goals and no exported id: a bare `pending` is
  // ambiguous, so it must reach neither - it used to fall through to a bound goal.
  g.startGoal(CHAT, "chat one's goal", { global: true, bound: CHAT });
  g.startGoal("bbbbbbbb-1111-2222-3333-444444444444", "chat two's goal", { global: true, bound: "bbbbbbbb-1111-2222-3333-444444444444" });
  assert.equal(g.resolveGoal("pending"), null, `a bare pending reached ${g.resolveGoal("pending")?.id}`);
  const clear = cli(["clear", "pending"]);
  assert.match(clear.stdout, /No goal set/, `clear pending removed a bound goal: ${clear.stdout}`);
  assert.equal(g.readGoal(CHAT)?.condition, "chat one's goal", "a bare pending deleted a bound goal");
  // With exactly one goal the placeholder is unambiguous and still reaches it.
  fresh("h13b");
  g.startGoal(CHAT, "the only goal", { global: true, bound: CHAT });
  assert.equal(g.resolveGoal("pending")?.id, CHAT, "the single-goal fallback was lost");
});

await check("H14 an impossible-only verdict is accepted", () => {
  assert.deepEqual(g.parseVerdict('{"impossible": true, "reason": "no credentials"}'), {
    met: false,
    impossible: true,
    reason: "no credentials",
  });
  assert.equal(g.parseVerdict('{"reason": "no decision"}'), null, "a verdict with neither key was accepted");
  // And it lands on the goal as impossible.
  fresh("h14");
  g.startGoal(CHAT, "blocked thing", { global: true, bound: CHAT });
  const after = g.recordVerdict(CHAT, g.parseVerdict('{"impossible": true, "reason": "no credentials"}'));
  assert.equal(after.status, "impossible");
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal lifecycle hardening: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
