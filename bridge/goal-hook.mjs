#!/usr/bin/env node
/**
 * The goal's judge — the Stop-hook half of the `/goal` replica.
 *
 * Claude Code's `/goal` is, in its own words, "a Stop hook plus a separate
 * evaluator": after each turn a model judges the condition, and if it is not
 * met the session starts another turn instead of returning control. Cursor has
 * the same two halves: a `stop` hook runs with the conversation and the turn's
 * status, and its answer carries `followup_message`, which starts the next turn
 * (read out of cursor-agent-exec 3.33.23: `case"stop" … followupMessage`).
 *
 * This script is the hook. Cursor invokes it (directly or through the local
 * goal command); it:
 *   1. reads the active goal for the conversation and exits quietly when none
 *      is active or when it is paused,
 *   2. collects what the turn surfaced (hook payload first, the CLI's own
 *      transcript when one is read),
 *   3. asks the judge model for a strict JSON verdict (goal.mjs evaluator
 *      contract; the judge never calls tools),
 *   4. records the verdict, then prints either nothing (goal finished) or the
 *      follow-up turn so Cursor keeps going.
 *
 * Judge: FLASH_GOAL_JUDGE is a command that receives the prompt on stdin and
 * prints the answer on stdout. Default: `node bridge/goal-ask.mjs --model
 * claude-haiku-5-5`, which goes through the same Flash endpoints a chat uses,
 * so the judge is a different, cheap model from the one doing the work — exactly
 * Claude Code's "fresh model decides", not the worker grading itself.
 *
 * Input (stdin): the hook payload Cursor passes, or any JSON/plain text. Common
 * keys understood: conversation_id, conversationId, status, and the transcript
 * in `transcript`, `transcript_path`, `messages` or `text`.
 *   node bridge/goal-hook.mjs --conversation <id> --text "..."     (manual/test)
 *
 * Output: `{"followup_message":"..."}` on stdout when a turn should follow,
 * `{}` otherwise (also on every error, so a goal never breaks a chat).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as goal from "./goal.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Cursor's loop_count ceiling before a follow-up would fight the client. */
export const MAX_FOLLOWUP_LOOPS = Number(process.env.FLASH_GOAL_MAX_LOOPS || 25);

/** Small file reader for the judge config (missing or broken = null). */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function arg(name, fallback = "") {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function readStdin() {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/**
 * The readable text of one transcript record. Cursor's rows are
 * `{role, message: {content: [{type:"text", text} | {type:"tool_use",…} |
 * {type:"tool_result",…}]}}`; older rows put `content` at the top level. Read
 * both, keep tool calls and their results short but present, and drop noise.
 */
export function recordText(o) {
  if (!o || typeof o !== "object") return "";
  if (o.type === "turn_ended") return "";
  const role = o.role || o.type || "?";
  const blocks = o?.message?.content ?? o?.content ?? o?.text ?? "";
  const parts = [];
  if (typeof blocks === "string") parts.push(blocks);
  else if (Array.isArray(blocks)) {
    for (const b of blocks) {
      if (!b || typeof b !== "object") { if (typeof b === "string") parts.push(b); continue; }
      if (b.type === "text" && b.text) parts.push(String(b.text));
      else if (b.type === "tool_use") parts.push(`[tool ${b.name || "?"} ${JSON.stringify(b.input ?? {}).slice(0, 400)}]`);
      else if (b.type === "tool_result") {
        const r = b.content ?? b.result ?? "";
        parts.push(`[tool result ${String(typeof r === "string" ? r : JSON.stringify(r)).slice(0, 600)}]`);
      } else if (b.type === "thinking" && b.thinking) parts.push(String(b.thinking).slice(0, 800));
    }
  }
  return parts.join("\n").trim();
}

/** The last N turns, oldest first, as readable text (the judge's input). */
export function turnsFromTranscript(file, { bytes = 400000, turns = 2 } = {}) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - bytes);
    const buf = Buffer.alloc(st.size - start);
    const fd = fs.openSync(file, "r");
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    const rows = buf.toString("utf8").split(/\r?\n/).filter(Boolean);
    // Split into turns at turn_ended markers; keep the newest `turns` complete
    // turns. A turn is "complete" once its turn_ended row is present.
    const groups = [];
    let current = [];
    for (const row of rows) {
      let o;
      try { o = JSON.parse(row); } catch { current.push({ role: "raw", text: row.slice(0, 1500) }); continue; }
      if (o.type === "turn_ended") {
        groups.push({ rows: current, status: o.status || "" });
        current = [];
      } else {
        current.push(o);
      }
    }
    if (current.length) groups.push({ rows: current, status: "open" });
    // A turn that has not ended yet (the user's new prompt, or the turn this very
    // hook is judging) carries no finished assistant work. Judging it is what made
    // the judge say "no evidence" while the previous turn had just finished. Keep
    // complete turns first; append an open turn only when nothing else exists.
    const complete = groups.filter((g) => g.status !== "open");
    const picked = complete.length ? complete.slice(-Math.max(1, turns)) : groups.slice(-1);
    return picked.map((g) => {
      const body = g.rows.map(recordText).filter(Boolean).join("\n");
      return `=== turn (${g.status}) ===\n${body}`;
    }).join("\n\n").slice(0, 200000);
  } catch {
    return "";
  }
}

/**
 * The tail of a Cursor transcript file (JSONL). Cursor's stop payload points at
 * a directory containing <conversation>.jsonl; the newest part is the turn that
 * just ended, which is what the judge must read.
 */
export function transcriptTail(file, options = {}) {
  return turnsFromTranscript(file, options);
}

/** Everything the turn surfaced, from whatever the hook gave us. */
export function turnTextFrom(payload) {
  if (typeof payload === "string") return payload.slice(0, 200000);
  const p = payload || {};
  for (const key of ["transcript", "messages", "text", "response", "final_message"]) {
    const v = p[key];
    if (typeof v === "string" && v.trim()) return v.slice(0, 200000);
    if (Array.isArray(v) && v.length) return JSON.stringify(v).slice(0, 200000);
  }
  if (typeof p.transcript_path === "string") {
    const target = p.transcript_path;
    try {
      const st = fs.statSync(target);
      if (st.isFile()) return transcriptTail(target);
      // A directory: prefer the file named after the conversation, else newest.
      const files = fs.readdirSync(target).filter((n) => n.endsWith(".jsonl"));
      const named = files.find((n) => p.conversation_id && n.startsWith(p.conversation_id));
      const pick = named || files.map((n) => ({ n, m: fs.statSync(path.join(target, n)).mtimeMs })).sort((a, b) => b.m - a.m)[0]?.n;
      if (pick) return transcriptTail(path.join(target, pick));
    } catch { /* fall through */ }
  }
  return "";
}

function parsePayload(raw) {
  const text = String(raw || "").trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}

/**
 * Ask the judge. `judgeCmd` may be an argv array ([exe, ...args]), the word
 * "node" (our goal-ask through Flash), or a custom command string (our own
 * config). With nothing configured the judge is goal-ask through this same
 * Node — the hook is run by Cursor with no environment, so it must have a
 * working default. Returns {met, impossible, reason} or throws.
 */
export function askJudge(prompt, judgeCmd) {
  const opts = { input: prompt, encoding: "utf8", timeout: Number(process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS) || 120000, windowsHide: true };
  // No explicit command: honour the persisted choice (provider, model, effort)
  // so a judge picked with goal-judge.mjs is the one that actually answers.
  if (judgeCmd === undefined && !process.env.FLASH_GOAL_JUDGE) {
    try {
      const cfg = readJson(path.join(HERE, "state", "goal-judge.json"));
      if (cfg?.judge === "deepseek") {
        const args = [path.join(HERE, "goal-ask.mjs"), "--deepseek"];
        if (cfg.model) args.push("--model", String(cfg.model));
        if (cfg.effort) args.push("--effort", String(cfg.effort));
        const res = spawnSync(process.execPath, args, opts);
        if (res.error) throw new Error(`judge failed to start: ${res.error.message}`);
        if (res.status !== 0) throw new Error(`judge exited ${res.status}: ${(res.stderr || "").slice(0, 300)}`);
        const verdict = goal.parseVerdict(res.stdout);
        if (!verdict) throw new Error(`judge answer is not a verdict: ${String(res.stdout).slice(0, 200)}`);
        const m = String(res.stderr || "").match(/goal-ask usage: (\{[^\n]*\})/);
        if (m) { const u = JSON.parse(m[1]); if (Number.isFinite(Number(u.tokens))) verdict.tokens = Number(u.tokens); }
        return verdict;
      }
      if (cfg?.model && cfg.judge === "claude") {
        const res = spawnSync(process.execPath, [path.join(HERE, "goal-ask.mjs"), "--model", String(cfg.model)], opts);
        if (res.error) throw new Error(`judge failed to start: ${res.error.message}`);
        if (res.status !== 0) throw new Error(`judge exited ${res.status}: ${(res.stderr || "").slice(0, 300)}`);
        const verdict = goal.parseVerdict(res.stdout);
        if (!verdict) throw new Error(`judge answer is not a verdict: ${String(res.stdout).slice(0, 200)}`);
        return verdict;
      }
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
  const cmd = judgeCmd ?? process.env.FLASH_GOAL_JUDGE ?? "node";
  if (!cmd) throw new Error("no judge configured (FLASH_GOAL_JUDGE)");
  let res;
  if (Array.isArray(cmd)) {
    res = spawnSync(cmd[0], cmd.slice(1), opts);
  } else if (cmd === "node") {
    res = spawnSync(process.execPath, [path.join(HERE, "goal-ask.mjs")], opts);
  } else if (!/\s/.test(cmd.trim())) {
    res = spawnSync(cmd, opts);
  } else {
    // "exe arg arg", where exe may contain spaces. Find the longest prefix that
    // is an existing file (so "C:\Program Files\nodejs\node.exe ..." splits at
    // the real executable), then split the rest on whitespace.
    const parts = cmd.trim().match(/"[^"]*"|\S+/g) || [];
    let exe = "";
    let rest = [];
    for (let take = parts.length; take >= 1; take -= 1) {
      const candidate = parts.slice(0, take).join(" ").replace(/^"|"$/g, "");
      if (fs.existsSync(candidate)) { exe = candidate; rest = parts.slice(take).map((a) => a.replace(/^"|"$/g, "")); break; }
    }
    if (!exe) { exe = parts[0]?.replace(/^"|"$/g, "") || cmd; rest = parts.slice(1).map((a) => a.replace(/^"|"$/g, "")); }
    res = spawnSync(exe, rest, opts);
  }
  if (res.error) throw new Error(`judge failed to start: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`judge exited ${res.status}: ${(res.stderr || "").slice(0, 300)}`);
  const verdict = goal.parseVerdict(res.stdout);
  if (!verdict) throw new Error(`judge answer is not a verdict: ${String(res.stdout).slice(0, 200)}`);
  // Token accounting: goal-ask writes its usage on stderr as "goal-ask usage: {...}".
  try {
    const m = String(res.stderr || "").match(/goal-ask usage: (\{[^\n]*\})/);
    if (m) { const u = JSON.parse(m[1]); if (Number.isFinite(Number(u.tokens))) verdict.tokens = Number(u.tokens); }
  } catch { /* usage is optional */ }
  return verdict;
}

export function runOnce({ conversationId, payload, judgeCmd } = {}) {
  let current = goal.readGoal(conversationId);
  if (!current || current.status !== "active") return { followup_message: "" };
  // One goal per session, as in Claude Code: a goal already driven by another
  // conversation is not judged here, so a second chat cannot inherit it.
  if (!goal.mayDrive(current, conversationId)) return { followup_message: "" };
  // A goal belongs to a project. If this chat is opened on a different one, the
  // goal is not judged here at all - that is how a Secondman goal reached a
  // bloupsie chat.
  if (!goal.sameWorkspace(current.boundWorkspace || current.workspace, workspaceOf(payload))) {
    goal.recordSkip(conversationId, "another project");
    return { followup_message: "" };
  }
  // Only inject after a turn that actually finished. An aborted, cancelled or
  // errored turn is not a place to start the next one: injecting there is what
  // cut a generation off mid-sentence.
  const turnState = turnStateOf(payload);
  if (turnState !== "ok") {
    goal.recordSkip(conversationId, `turn ${turnState}`);
    return { followup_message: "" };
  }
  // The owner stopping the generation is an instruction: go quiet now, and stay
  // quiet until they resume. Saying "not met, continue" after a manual stop is
  // exactly the loop the owner had to fight with STOP.
  const stopped = detectUserStop(payload);
  if (stopped) {
    goal.noteUserStop(conversationId, stopped);
    return { followup_message: "" };
  }
  // A turn that ended by handing work to subagents, background tasks or a running
  // process is WAITING, not unfinished. Prompting it here is what produced
  // "I'll continue when the subagents come back" followed by an interrupt.
  const waiting = waitingForBackground(turnTextFrom(payload));
  if (waiting) {
    goal.recordSkip(conversationId, `waiting: ${waiting}`);
    return { followup_message: "" };
  }
  // Cursor's own loop counter is a hard cap: past it, a follow-up would fight the
  // client instead of helping the goal.
  const loops = Number(payload?.loop_count);
  if (Number.isFinite(loops) && loops >= MAX_FOLLOWUP_LOOPS) {
    goal.recordSkip(conversationId, `loop_count ${loops}`);
    return { followup_message: "" };
  }
  // One follow-up per turn: a repeated stop for the same turn (a retry, a
  // re-render) must not queue a second prompt.
  const turnKey = String(payload?.generation_id || payload?.session_id || "");
  if (turnKey && current.lastTurnKey === turnKey) {
    goal.recordSkip(conversationId, "same turn already answered");
    return { followup_message: "" };
  }
  // Claim it on the first judgement: from now on only this conversation drives it.
  if (!current.boundConversationId) current = goal.bindGoal(conversationId) || current;
  const turn = turnTextFrom(payload);
  // Cursor's stop payload carries the turn's metadata, not its prose, so a
  // follow-up turn would otherwise be judged against an empty or stale turn
  // (observed live 08:48: the judge quoted the previous turn). When the payload
  // has no usable text, judge the goal's recorded state and evidence instead.
  const evidence = String(turn || "").trim() || goal.evidenceText(current);
  const prompt = goal.evaluatorPrompt(current, evidence);
  let verdict;
  try {
    verdict = askJudge(prompt, judgeCmd);
  } catch (error) {
    const after = goal.recordFailure(conversationId, error instanceof Error ? error.message : String(error));
    return { followup_message: after?.status === "paused" ? goal.followupFor(after) : "" };
  }
  const after = goal.recordVerdict(conversationId, verdict, { turnKey });
  // Finished goals report once; active goals get the next turn.
  return { followup_message: goal.followupFor(after) };
}

/**
 * Does the turn say it is waiting on something that will finish on its own?
 *
 * The agent's own words are the signal: "I'll continue when the subagents come
 * back", "waiting for the background task", "the build is still running". A
 * goal may not prompt such a turn - the work is in flight, and a follow-up
 * interrupts it. Returns the matched phrase, or "" when the turn is not waiting.
 */
export function waitingForBackground(turnText) {
  const text = String(turnText ?? "");
  if (!text.trim()) return "";
  const patterns = [
    /\b(wait|waiting|waits)\b[^.]{0,80}\b(sub-?agents?|background|tasks?|jobs?|workers?|process(?:es)?|runs?|builds?|tests?)\b/i,
    /\b(sub-?agents?|background tasks?|background jobs?|workers?)\b[^.]{0,60}\b(are|is|still|come back|return|finish|complete|running|working)\b/i,
    /\b(once|when|after)\b[^.]{0,60}\b(sub-?agents?|background|tasks?|jobs?)\b[^.]{0,40}\b(come back|return|finish|complete|done)\b/i,
    // Something EXTERNAL is still running. "still working on the tests" is the
    // agent describing its own progress and must not count.
    /\b(still|currently)\s+(running|in progress|building|processing|compiling)\b/i,
    /\bI(?:'ll| will)\s+(continue|resume|pick (?:this )?up)\b[^.]{0,80}\b(after|when|once)\b/i,
    /\bleft (?:it )?running\b|\brunning in the background\b|\basynchronously\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[0].replace(/\s+/g, " ").slice(0, 80);
  }
  return "";
}

/**
 * Did the owner stop this generation?
 *
 * Two independent signals, because a single unverified field is not enough:
 *   1. the transcript's own end-of-turn record - Cursor writes `turn_ended` with
 *      a non-success status when a generation is aborted, and the stop hook is
 *      handed that transcript path;
 *   2. the stop payload's `status`, when Cursor sends one.
 * Either one means "the owner pressed stop", which is an instruction, not a
 * verdict: the goal must go quiet until the owner resumes it.
 */
export function detectUserStop(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const state = turnStateOf(p);
  if (state === "aborted" || state === "error") return `turn ${state}`;
  const record = transcriptTurnStatus(p);
  if (record === "aborted" || record === "error") return `transcript turn ${record}`;
  return "";
}

/**
 * The status of the newest `turn_ended` record in the transcript the payload
 * points at. "" when there is none or it cannot be read.
 */
export function transcriptTurnStatus(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const target = String(p.transcript_path || "");
  if (!target) return "";
  let file = target;
  try {
    if (fs.statSync(target).isDirectory()) {
      const files = fs.readdirSync(target).filter((n) => n.endsWith(".jsonl"));
      const named = files.find((n) => p.conversation_id && n.startsWith(p.conversation_id));
      const pick = named || files[0];
      if (!pick) return "";
      file = path.join(target, pick);
    }
  } catch {
    return "";
  }
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - 200000);
    const buf = Buffer.alloc(st.size - start);
    const fd = fs.openSync(file, "r");
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    const rows = buf.toString("utf8").split(/\r?\n/).filter(Boolean);
    for (let i = rows.length - 1; i >= 0 && i >= rows.length - 40; i -= 1) {
      try {
        const o = JSON.parse(rows[i]);
        if (o && o.type === "turn_ended") return String(o.status || "").toLowerCase();
      } catch { /* keep scanning older rows */ }
    }
  } catch { /* unreadable transcript is not evidence */ }
  return "";
}

/** The project this stop belongs to, from the payload Cursor sends. */
export function workspaceOf(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const roots = p.workspace_roots;
  if (Array.isArray(roots) && roots.length && typeof roots[0] === "string") return roots[0];
  if (typeof roots === "string" && roots) return roots;
  return String(p.workspace || p.workspaceRoot || p.cwd || "");
}

/**
 * Did the turn this stop reports actually finish? Cursor sends `status`; anything
 * that is not a clean success (aborted, cancelled, error) must not be followed by
 * another prompt, because the owner or the client already stopped that turn.
 */
export function turnStateOf(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const raw = p.status ?? p.turn_status ?? p.reason;
  if (raw === undefined || raw === null || raw === "") return "ok"; // older clients: do not block
  const s = String(raw).toLowerCase();
  if (["success", "ok", "completed", "done", "stop", "stopped", "end_turn", "finished"].includes(s)) return "ok";
  if (["abort", "aborted", "cancelled", "canceled", "interrupted", "user_stop", "stopped_by_user"].includes(s)) return "aborted";
  if (["error", "failed", "failure", "timeout"].includes(s)) return "error";
  return "ok"; // an unknown status is not evidence of an abort
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  let out = { followup_message: "" };
  try {
    const raw = readStdin();
    const payload = parsePayload(raw);
    const conversationId =
      arg("--conversation") ||
      (typeof payload === "object" ? payload.conversation_id || payload.conversationId || "" : "") ||
      payload?.conversation?.id ||
      "default";
    out = runOnce({ conversationId, payload });
  } catch { /* a goal never breaks a chat */ }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
