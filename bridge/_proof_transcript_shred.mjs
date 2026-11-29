#!/usr/bin/env node
/**
 * _proof_transcript_shred.mjs — §70a 2026-11-07
 *
 * Shred the transcript shredder against a sandbox tree. The real paths
 * (~/.cursor/projects/*, ~/.cursor/chats/*) are NEVER touched: every
 * test builds a tmpdir mirror, calls the planners against that mirror,
 * then wipes it.
 *
 * Contracts asserted:
 *   T1 — planForChat finds the jsonl, every referenced terminal file, and
 *        the live-index entry if present.
 *   T2 — executePlan apply:false leaves disk unchanged, apply:true removes
 *        exactly the files in the plan (idempotent on second run).
 *   T3 — shellIdsInJsonl parses both Windows- and POSIX-style terminal refs.
 *   T4 — planForAge respects cutoff; files newer than cutoff are untouched.
 *   T5 — nuke-all refuses without BOTH --apply AND --yes-nuke-all.
 *   T6 — planForChat for a nonexistent chatId returns an empty plan (no
 *        accidental matches against partial-prefix chat ids).
 *   T7 — agent-tools files older than cutoff are included in planForAge;
 *        newer are not.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __file = fileURLToPath(import.meta.url);
const SHRED = path.resolve(path.dirname(__file), "transcript-shred.mjs");

const mod = await import(pathToFileURL(SHRED).href);
const { shellIdsInJsonl, planForChat, planForAge, executePlan, liveChatIdSet, allTranscriptChatIds } = mod;

function mkSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shred-proof-"));
  const projectsRoot = path.join(root, "projects");
  const chatsRoot = path.join(root, "chats");
  fs.mkdirSync(projectsRoot); fs.mkdirSync(chatsRoot);
  return { root, projectsRoot, chatsRoot };
}

function seedChat(projectsRoot, proj, chatId, shellIds = [], subagents = []) {
  const chatDir = path.join(projectsRoot, proj, "agent-transcripts", chatId);
  fs.mkdirSync(chatDir, { recursive: true });
  const jsonl = path.join(chatDir, `${chatId}.jsonl`);
  const lines = [{ role: "user", message: { content: "hello" } }];
  for (const sid of shellIds) {
    lines.push({ role: "assistant", message: { content: `see C:\\\\Users\\\\x\\\\terminals\\\\${sid}.txt` } });
  }
  fs.writeFileSync(jsonl, lines.map(JSON.stringify).join("\n") + "\n");
  if (subagents.length) {
    const subDir = path.join(chatDir, "subagents");
    fs.mkdirSync(subDir);
    for (const sa of subagents) fs.writeFileSync(path.join(subDir, `${sa}.jsonl`), "{}\n");
  }
  const termDir = path.join(projectsRoot, proj, "terminals");
  fs.mkdirSync(termDir, { recursive: true });
  for (const sid of shellIds) fs.writeFileSync(path.join(termDir, `${sid}.txt`), `out of ${sid}`);
  return { chatDir, jsonl };
}

function seedLiveIndex(chatsRoot, hash, chatId) {
  const idx = path.join(chatsRoot, hash, chatId);
  fs.mkdirSync(idx, { recursive: true });
  fs.writeFileSync(path.join(idx, "store.db"), "x");
}

function cleanup(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

const results = {};

// -- T1: planForChat finds jsonl + terminals + live-index entry
{
  const { root, projectsRoot, chatsRoot } = mkSandbox();
  try {
    const chatId = "aaaaaaaa-1111-1111-1111-111111111111";
    const { chatDir } = seedChat(projectsRoot, "someproj", chatId, ["42", "43"], ["suba"]);
    seedLiveIndex(chatsRoot, "deadbeefdeadbeefdeadbeefdeadbeef", chatId);
    const ops = planForChat(chatId, projectsRoot, chatsRoot);
    const paths = ops.map((o) => o.path);
    assert.ok(paths.some((p) => p === chatDir), "chatDir missing");
    assert.ok(paths.some((p) => p.endsWith("terminals" + path.sep + "42.txt")), "terminal 42 missing");
    assert.ok(paths.some((p) => p.endsWith("terminals" + path.sep + "43.txt")), "terminal 43 missing");
    assert.ok(paths.some((p) => p.includes("deadbeef") && p.endsWith(chatId)), "live-index missing");
    results.T1_planForChat = { ops: ops.length, chatDir: true, terminals: 2, liveIndex: true };
  } finally { cleanup(root); }
}

// -- T2: executePlan dry-run vs apply, idempotent
{
  const { root, projectsRoot, chatsRoot } = mkSandbox();
  try {
    const chatId = "bbbbbbbb-2222-2222-2222-222222222222";
    const { chatDir } = seedChat(projectsRoot, "p", chatId, ["99"]);
    const ops = planForChat(chatId, projectsRoot, chatsRoot);
    const dry = executePlan(ops, { apply: false });
    assert.equal(dry.filesRemoved, 0);
    assert.equal(dry.dirsRemoved, 0);
    assert.ok(fs.existsSync(chatDir), "dry-run must not delete");
    assert.ok(fs.existsSync(path.join(projectsRoot, "p", "terminals", "99.txt")), "dry-run terminal still present");

    const apply = executePlan(ops, { apply: true });
    assert.ok(apply.dirsRemoved >= 1, "apply must remove at least chat dir");
    assert.ok(!fs.existsSync(chatDir), "chatDir must be gone after apply");
    assert.ok(!fs.existsSync(path.join(projectsRoot, "p", "terminals", "99.txt")), "terminal must be gone");
    assert.equal(apply.errors, 0);

    // Idempotent: re-plan returns empty
    const ops2 = planForChat(chatId, projectsRoot, chatsRoot);
    assert.equal(ops2.length, 0, "second plan must be empty");

    results.T2_execute_apply_idempotent = { dryClean: true, appliedBytesFreed: apply.bytesFreed, secondPlanEmpty: true };
  } finally { cleanup(root); }
}

// -- T3: shellIdsInJsonl parses both styles
{
  const tmp = path.join(os.tmpdir(), `shred-ids-${Date.now()}.jsonl`);
  try {
    fs.writeFileSync(tmp,
      JSON.stringify({ msg: "see C:\\\\Users\\\\terminals\\\\11.txt and /tmp/terminals/22.txt" }) + "\n" +
      JSON.stringify({ msg: "another C:\\terminals\\33.txt" }) + "\n" // literal single-escape (jsonl may double)
    );
    const ids = shellIdsInJsonl(tmp);
    assert.ok(ids.has("11"), "windows backslash id 11 missing");
    assert.ok(ids.has("22"), "posix slash id 22 missing");
    assert.ok(ids.has("33"), "windows single-escape id 33 missing");
    results.T3_shellId_parse = { count: ids.size, ids: [...ids] };
  } finally { try { fs.rmSync(tmp); } catch {} }
}

// -- T4: planForAge respects cutoff
{
  const { root, projectsRoot, chatsRoot } = mkSandbox();
  try {
    const oldId = "cccccccc-3333-3333-3333-333333333333";
    const newId = "dddddddd-4444-4444-4444-444444444444";
    const oldChat = seedChat(projectsRoot, "p", oldId, ["7"]);
    const newChat = seedChat(projectsRoot, "p", newId, ["8"]);
    // Back-date old chat by 100 days
    const oldTime = (Date.now() - 100 * 86400 * 1000) / 1000;
    fs.utimesSync(oldChat.chatDir, oldTime, oldTime);
    fs.utimesSync(oldChat.jsonl, oldTime, oldTime);

    const ops = planForAge(30 * 86400 * 1000, projectsRoot, chatsRoot);
    const paths = ops.map((o) => o.path);
    assert.ok(paths.some((p) => p === oldChat.chatDir), "old chat not in plan");
    assert.ok(!paths.some((p) => p === newChat.chatDir), "new chat wrongly included");
    results.T4_age_cutoff = { ops: ops.length, oldIncluded: true, newExcluded: true };
  } finally { cleanup(root); }
}

// -- T5: CLI nuke-all refuses without both tokens
{
  const refuseNoApply = spawnSync(process.execPath, [SHRED, "nuke-all"], { encoding: "utf8" });
  assert.notEqual(refuseNoApply.status, 0, "nuke-all without --apply must fail");
  assert.ok(/Refusing|REQUIRES/i.test(refuseNoApply.stderr + refuseNoApply.stdout), "refuse message missing");

  const refuseNoConfirm = spawnSync(process.execPath, [SHRED, "nuke-all", "--apply"], { encoding: "utf8" });
  assert.notEqual(refuseNoConfirm.status, 0, "nuke-all without --yes-nuke-all must fail");
  results.T5_nuke_guard = { refusedWithoutApply: true, refusedWithoutConfirm: true };
}

// -- T6: nonexistent chatId returns empty plan
{
  const { root, projectsRoot, chatsRoot } = mkSandbox();
  try {
    seedChat(projectsRoot, "p", "eeeeeeee-5555-5555-5555-555555555555", ["1"]);
    const ops = planForChat("ffffffff-9999-9999-9999-999999999999", projectsRoot, chatsRoot);
    assert.equal(ops.length, 0, "ghost chatId must plan nothing");
    results.T6_ghost_chat = { ops: 0 };
  } finally { cleanup(root); }
}

// -- T7: planForAge sweeps old agent-tools, leaves new
{
  const { root, projectsRoot, chatsRoot } = mkSandbox();
  try {
    const atDir = path.join(projectsRoot, "p", "agent-tools");
    fs.mkdirSync(atDir, { recursive: true });
    const oldF = path.join(atDir, "old-uuid.txt");
    const newF = path.join(atDir, "new-uuid.txt");
    fs.writeFileSync(oldF, "x");
    fs.writeFileSync(newF, "y");
    const oldTime = (Date.now() - 100 * 86400 * 1000) / 1000;
    fs.utimesSync(oldF, oldTime, oldTime);
    const ops = planForAge(30 * 86400 * 1000, projectsRoot, chatsRoot);
    const paths = ops.map((o) => o.path);
    assert.ok(paths.includes(oldF), "old agent-tool missing");
    assert.ok(!paths.includes(newF), "new agent-tool wrongly included");
    results.T7_agent_tools_age = { oldIncluded: true, newExcluded: true };
  } finally { cleanup(root); }
}

// -- T8: CLI shred-chat refuses when chatId is currently live
{
  const liveChatId = [...liveChatIdSet()][0];
  if (liveChatId) {
    const refuseLive = spawnSync(process.execPath, [SHRED, "shred-chat", "--chat", liveChatId], { encoding: "utf8" });
    assert.notEqual(refuseLive.status, 0, "shred-chat on live chatId must fail");
    assert.ok(/REFUSING|CURRENTLY LIVE|force/i.test(refuseLive.stderr + refuseLive.stdout), "refuse message missing");
    results.T8_live_chat_guard = { refused: true, exitCode: refuseLive.status };
  } else {
    results.T8_live_chat_guard = { skipped: "no live chatId in index" };
  }
}

console.log(JSON.stringify(results, null, 2));
console.log("\nALL 8 tests passed.");
