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
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as goal from "./goal.mjs";
import { usableEffort } from "./goal.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Cursor's loop_count ceiling before a follow-up would fight the client. */
function positiveLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
/**
 * Cursor's loop_count ceiling. NO LONGER used to stop a goal - see the note in
 * `runOnce`. A client counter that stops incrementing is not a spent budget, and
 * stopping on it silenced a live chat for 88 minutes. The real bound is the prompt
 * ledger (`MAX_FOLLOWUPS_PER_HOUR`), counted from prompts actually emitted.
 */
export const MAX_FOLLOWUP_LOOPS = positiveLimit(process.env.FLASH_GOAL_MAX_LOOPS, 25);
/**
 * How many consecutive "waiting" skips before the hook asks for a status report.
 * A skip means no new turn, so a repeated waiting match used to silence a goal for
 * ever (a real 45-minute outage). Three is enough to be sure it is not a one-off.
 */
export const WAITING_SKIP_LIMIT = positiveLimit(process.env.FLASH_GOAL_WAITING_SKIPS, 3);
/**
 * The second, independent cap: prompts one continuous run may receive in a
 * rolling hour, whatever Cursor's `loop_count` says (an older client, or one
 * that repeats 0 forever, otherwise lets a goal prompt without end). Cursor's
 * enforced loop limit is null so a goal can run for days; this bounds a run.
 */
export const MAX_FOLLOWUPS_PER_HOUR = positiveLimit(process.env.FLASH_GOAL_MAX_FOLLOWUPS_PER_HOUR, 120);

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
  const blocks = o?.message?.content ?? o?.content ?? o?.text ?? "";
  const parts = [];
  const push = (b) => {
    if (!b || typeof b !== "object") { if (typeof b === "string") parts.push(b); return; }
    if (b.type === "text" && b.text) parts.push(String(b.text));
    else if (b.type === "tool_use") parts.push(`[tool ${b.name || "?"} ${JSON.stringify(b.input ?? {}).slice(0, 400)}]`);
    else if (b.type === "tool_result") {
      const r = b.content ?? b.result ?? "";
      const text = typeof r === "string" ? r : Array.isArray(r)
        ? r.map((x) => (typeof x === "string" ? x : x?.text ?? "")).join(" ")
        : JSON.stringify(r);
      parts.push(`[tool result ${String(text).slice(0, 600)}]`);
    } else if (b.type === "thinking" && b.thinking) parts.push(String(b.thinking).slice(0, 800));
  };
  // A single content object (not an array) is a block too, or its text is lost.
  if (blocks && typeof blocks === "object" && !Array.isArray(blocks)) push(blocks);
  else if (Array.isArray(blocks)) for (const b of blocks) push(b);
  else if (typeof blocks === "string") parts.push(blocks);
  return parts.join("\n").trim();
}

/**
 * Only the agent's OWN words from a turn: its text and thinking, never tool inputs
 * or tool results.
 *
 * The waiting guard reads the agent's intent, and a turn's transcript also contains
 * every file it read and every command it printed. Judging "is this turn waiting?"
 * on that text let SOURCE CODE silence a live goal: this very file's comment
 * (`// verb like "finish": "The subagents will report back when they finish"`) was
 * read as the agent announcing it was waiting, and the goal skipped for 23 minutes
 * until the next turn arrived.
 */
export function assistantWords(o) {
  if (!o || typeof o !== "object") return "";
  if (o.type === "turn_ended") return "";
  const blocks = o?.message?.content ?? o?.content ?? o?.text ?? "";
  const parts = [];
  const push = (b) => {
    if (!b || typeof b !== "object") { if (typeof b === "string") parts.push(b); return; }
    if (b.type === "text" && b.text) parts.push(String(b.text));
    else if (b.type === "thinking" && b.thinking) parts.push(String(b.thinking).slice(0, 800));
    // tool_use and tool_result are deliberately dropped.
  };
  if (blocks && typeof blocks === "object" && !Array.isArray(blocks)) push(blocks);
  else if (Array.isArray(blocks)) for (const b of blocks) push(b);
  else if (typeof blocks === "string") parts.push(blocks);
  return parts.join("\n").trim();
}

/**
 * Every row in the read window, as objects (unparseable rows kept as `raw`).
 *
 * The window is aligned to a row boundary: it starts at the first newline at or
 * after `size - bytes`, so the newest rows are never cut. Round 2 read the raw
 * window and DROPPED a partial first line - correct for a straddled row in the
 * middle of the file, but it silently lost the whole turn when the newest row was
 * itself bigger than the window: one 500 KB assistant row (a long tool result, a
 * big diff) left the judge an EMPTY turn, so it judged the work not done. A single
 * row larger than the window is now read whole (the window grows to that one row
 * and no further), so the evidence the judge exists to read is never dropped.
 */
function rowsOf(file, bytes) {
  const st = fs.statSync(file);
  const size = st.size;
  let start = Math.max(0, size - bytes);
  if (start > 0) {
    // Read just enough to reach the newline that begins the first whole row. The
    // gap is one row, so this reads at most that row's length; a row bigger than
    // `bytes` is read from its own start so it survives.
    let aligned = start;
    const probeLen = Math.min(4096, size - start);
    const probe = Buffer.alloc(probeLen);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, probe, 0, probeLen, start);
      const nl = probe.indexOf(0x0a);
      if (nl >= 0) {
        aligned = start + nl + 1;
      } else {
        // No newline in the next 4 KB: this is one very long row. Walk back to
        // the start of the row that CONTAINS `start` (bounded by MAX_ROW_SCAN).
        aligned = start;
        const back = Math.min(MAX_ROW_BACKSCAN, start);
        const head = Buffer.alloc(back);
        fs.readSync(fd, head, 0, back, start - back);
        const at = head.lastIndexOf(0x0a);
        aligned = at >= 0 ? start - back + at + 1 : 0;
      }
    } finally { fs.closeSync(fd); }
    start = aligned;
  }
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
  const lines = buf.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
  const rows = [];
  for (let i = 0; i < lines.length; i += 1) {
    try { rows.push(JSON.parse(lines[i])); } catch {
      // A line that still will not parse is kept as raw evidence rather than
      // dropped: an unparseable newest row is exactly what a judge must see.
      rows.push({ role: "raw", text: lines[i].slice(0, 1500) });
    }
  }
  return rows;
}

/** The furthest back a window may walk to find a row start (a 200 MB row is not a transcript). */
const MAX_ROW_BACKSCAN = 64 * 1024 * 1024;

/**
 * The last N turns, oldest first, as readable text (the judge's input).
 *
 * Only a turn that ENDED is complete. Turns with no ended marker are open. A
 * turn whose rows are all markers (two `turn_ended` back to back, which Cursor
 * writes after a stop) has no work to judge and must not take one of the N slots.
 */
export function turnsFromTranscript(file, { bytes = 400000, turns = 2 } = {}) {
  try {
    // The file may be a directory or a dangling link the payload pointed at; a
    // transcript that is not a readable regular file has no turns, and must fail
    // open rather than throw inside Cursor's stop.
    let st;
    try { st = fs.statSync(file); } catch { return ""; }
    if (!st.isFile()) return "";
    const groups = [];
    let current = [];
    for (const o of rowsOf(file, bytes)) {
      if (o && o.type === "turn_ended") {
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
    // turns that hold work first; fall back to the newest open one only when
    // nothing else exists.
    const complete = groups.filter((g) => g.status !== "open");
    const hasWork = (g) => g.rows.some((r) => recordText(r));
    const withWork = complete.filter(hasWork);
    const picked = withWork.length
      ? withWork.slice(-Math.max(1, turns))
      : complete.length ? complete.slice(-Math.max(1, turns)) : groups.filter(hasWork).slice(-1);
    const joined = picked.map((g) => {
      const body = g.rows.map(recordText).filter(Boolean).join("\n");
      return `=== turn (${g.status}) ===\n${body}`;
    }).join("\n\n");
    // Keep the NEWEST text when a turn is larger than the budget. Truncating the
    // start kept the oldest 200 KB of a huge turn and dropped the assistant's
    // final words - the exact evidence the judge exists to read.
    return joined.length > 200000 ? joined.slice(-200000) : joined;
  } catch {
    return "";
  }
}

/**
 * The newest turn's ASSISTANT WORDS only, for the waiting guard.
 *
 * The guard asks "did the agent say it is waiting for something?". Reading the whole
 * turn text answered that question with whatever the agent had PRINTED - file
 * contents, command output, its own source. Live failure: this file's comment
 * ("verb like finish: The subagents will report back when they finish") was read as
 * the agent announcing it was waiting, and a real goal skipped until the next turn.
 *
 * Returns "" when the transcript is unreadable, so the guard fails open (prompting).
 */
export function assistantWordsFromTranscript(file, { bytes = 400000, turns = 1 } = {}) {
  try {
    let st;
    try { st = fs.statSync(file); } catch { return ""; }
    if (!st.isFile()) return "";
    const groups = [];
    let current = [];
    for (const o of rowsOf(file, bytes)) {
      if (o && o.type === "turn_ended") {
        groups.push(current);
        current = [];
      } else {
        current.push(o);
      }
    }
    if (current.length) groups.push(current);
    const complete = groups.filter((rows) => rows.length);
    const picked = complete.slice(-Math.max(1, turns));
    const joined = picked.map((rows) => rows.map(assistantWords).filter(Boolean).join("\n")).join("\n");
    return joined.length > 200000 ? joined.slice(-200000) : joined;
  } catch {
    return "";
  }
}

/**
 * The assistant's own words for this turn, from whichever source the payload has.
 * Plain-string transcripts count as the agent's words; a payload `transcript` field
 * does too. A path is read assistant-only.
 */
export function assistantTurnText(payload) {
  if (typeof payload === "string") return payload.slice(0, 200000);
  const p = payload || {};
  for (const key of ["transcript", "text", "response", "final_message"]) {
    const v = p[key];
    if (typeof v === "string" && v.trim()) return v.slice(0, 200000);
  }
  if (Array.isArray(p.messages) && p.messages.length) {
    const rows = p.messages.filter((m) => m && typeof m === "object");
    const assistant = rows.filter((m) => /assistant|agent|model/i.test(String(m.role || "")));
    const picked = assistant.length ? assistant : rows.length > 1 ? rows.slice(0, -1) : rows;
    return picked.map((m) => assistantWords(m)).filter(Boolean).slice(-2).join("\n\n").slice(0, 200000);
  }
  if (typeof p.transcript_path === "string") {
    const file = transcriptFileFrom(p.transcript_path, p);
    if (file) return assistantWordsFromTranscript(file);
  }
  return "";
}

/** Everything the turn surfaced, from whatever the hook gave us. */
export function turnTextFrom(payload) {  if (typeof payload === "string") return payload.slice(0, 200000);
  const p = payload || {};
  for (const key of ["transcript", "text", "response", "final_message"]) {
    const v = p[key];
    if (typeof v === "string" && v.trim()) return v.slice(0, 200000);
  }
  if (Array.isArray(p.messages) && p.messages.length) return messagesText(p.messages);
  if (typeof p.transcript_path === "string") {
    const file = transcriptFileFrom(p.transcript_path, p);
    if (file) return transcriptTail(file);
  }
  return "";
}

/**
 * The readable part of a `messages` array: the finished agent turns, without the
 * user's newest prompt. A stop payload may include the whole conversation, and
 * the last row then is the prompt the agent is answering - reading it is the
 * "judge read the USER's brand-new prompt" failure.
 */
function messagesText(messages) {
  const rows = messages.filter((m) => m && typeof m === "object");
  const assistant = rows.filter((m) => /assistant|agent|model/i.test(String(m.role || "")));
  // The agent's finished words, never the prompt it is answering. With no agent
  // row at all, the older rows are still the only evidence there is.
  const picked = assistant.length ? assistant : rows.length > 1 ? rows.slice(0, -1) : rows;
  return picked.map((m) => recordText(m)).filter(Boolean).slice(-2).join("\n\n").slice(0, 200000);
}

/**
 * The one transcript file a payload points at. `transcript_path` may name the
 * file itself or the conversation's directory (several `<uuid>.jsonl` files, the
 * newest is the live one). The conversation id is read from any of its shapes,
 * so a directory resolves to THIS chat's file rather than whichever name sorts
 * first. Both the reader and the stop detector use this, so they always read
 * the same file.
 */
export function transcriptFileFrom(target, payload = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  let st;
  try { st = fs.statSync(target); } catch { return ""; }
  if (st.isFile()) return target;
  let names = [];
  try { names = fs.readdirSync(target).filter((n) => n.endsWith(".jsonl")); } catch { return ""; }
  if (!names.length) return "";
  const ids = [p.conversation_id, p.conversationId, p.conversation?.id, p.chat_id, p.session_id]
    .filter((v) => typeof v === "string" && v);
  const named = names.find((n) => ids.some((id) => n.startsWith(id) || n.includes(id)));
  if (named) return path.join(target, named);
  try {
    return path.join(target, names.map((n) => ({ n, m: fs.statSync(path.join(target, n)).mtimeMs })).sort((a, b) => b.m - a.m)[0].n);
  } catch {
    return path.join(target, names[0]);
  }
}

/** The tail of a Cursor transcript file (JSONL): the newest ended turns. */
export function transcriptTail(file, options = {}) {
  return turnsFromTranscript(file, options);
}

function parsePayload(raw) {
  const text = String(raw || "").trim();
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}

/**
 * The judge failed. Attach goal-ask's machine-readable verdict, if it printed one.
 *
 * This existed at ONE throw site and the two inside the persisted-config path (the
 * DeepSeek one every chat actually uses) were left throwing a plain Error. Result: the
 * hook could not tell one dead account from a spent provider, and a Whop chat paused
 * "judge provider out of quota" while the fresh 5th account sat unused. Every site now
 * goes through here, so a future path cannot silently lose the distinction again.
 */
function judgeExitError(res) {
  const error = new Error(`judge exited ${res.status}: ${(res.stderr || "").slice(0, 300)}`);
  const structured = String(res.stderr || "").match(/goal-ask verdict: (\{[^\n]*\})/);
  if (structured) {
    try {
      const facts = JSON.parse(structured[1]);
      error.allQuota = facts.allQuota === true;
      error.rows = Number(facts.rows) || 0;
      error.outcomes = Array.isArray(facts.outcomes) ? facts.outcomes : [];
    } catch { /* a malformed line just leaves the error plain */ }
  }
  return error;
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
  // so a judge picked with goal-judge.mjs is the one that actually answers. The
  // choice lives beside the goals, so a sandboxed run (FLASH_GOAL_DIR) never
  // reads the owner's live judge setting.
  if (judgeCmd === undefined && !process.env.FLASH_GOAL_JUDGE) {
    try {
      const cfg = readJson(path.join(path.dirname(goal.goalDir()), "goal-judge.json"));
      // deepseek and qwen are both engine-routed: the same routed-ask route
      // (engine's account chain for DeepSeek, the local Qwen4 row for qwen).
      if (cfg?.judge === "deepseek" || cfg?.judge === "qwen") {
        const args = [path.join(HERE, "goal-ask.mjs"), "--deepseek"];
        if (cfg.model) args.push("--model", String(cfg.model));
        // Sanitise here: the hook reads the file itself rather than running the
        // CLI, so an effort written by hand or by an older version ("medium")
        // reached goal-ask, which refused it, and EVERY judged turn failed with
        // "judge exited 2" until the file was fixed. Unknown means the default.
        // Each judge validates against its OWN scale (DeepSeek low/high/max,
        // Qwen4 low/high/xhigh) - usableEffort does that split.
        const effort = usableEffort(cfg.effort, cfg.judge);
        if (effort) args.push("--effort", effort);
        if (cfg.judge === "qwen") args.push("--qwen");
        const res = spawnSync(process.execPath, args, opts);
        if (res.error) throw new Error(`judge failed to start: ${res.error.message}`);
        if (res.status !== 0) throw judgeExitError(res);
        const verdict = goal.parseVerdict(res.stdout);
        if (!verdict) throw new Error(`judge answer is not a verdict: ${String(res.stdout).slice(0, 200)}`);
        const m = String(res.stderr || "").match(/goal-ask usage: (\{[^\n]*\})/);
        if (m) { const u = JSON.parse(m[1]); if (Number.isFinite(Number(u.tokens))) verdict.tokens = Number(u.tokens); }
        return verdict;
      }
      if (cfg?.model && cfg.judge === "claude") {
        const res = spawnSync(process.execPath, [path.join(HERE, "goal-ask.mjs"), "--model", String(cfg.model)], opts);
        if (res.error) throw new Error(`judge failed to start: ${res.error.message}`);
        if (res.status !== 0) throw judgeExitError(res);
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
  // Defaulting to goal-ask with NO flags meant "the Claude transport", so a missing
  // or unreadable goal-judge.json silently spent the owner's Claude quota instead of
  // using the DeepSeek rows they configured - observed live as a weekly-limit pause
  // with no provider named. A choice that cannot be read is an error, not a switch.
  if (judgeCmd === undefined && (cmd === "node" || cmd === "")) {
    throw new Error(
      "judge not configured: no goal-judge.json beside the goal store, and no FLASH_GOAL_JUDGE. " +
        "Run `node bridge/goal-judge.mjs deepseek` (or `claude`) to choose a provider.",
    );
  }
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
  if (res.status !== 0) throw judgeExitError(res);
  const verdict = goal.parseVerdict(res.stdout);
  if (!verdict) throw new Error(`judge answer is not a verdict: ${String(res.stdout).slice(0, 200)}`);
  // Token accounting: goal-ask writes its usage on stderr as "goal-ask usage: {...}".
  try {
    const m = String(res.stderr || "").match(/goal-ask usage: (\{[^\n]*\})/);
    if (m) { const u = JSON.parse(m[1]); if (Number.isFinite(Number(u.tokens))) verdict.tokens = Number(u.tokens); }
  } catch { /* usage is optional */ }
  return verdict;
}

/**
 * Where the hook keeps its own per-chat bookkeeping (a claim marker per judged
 * turn and the injection ledger). Beside the goals, so FLASH_GOAL_DIR moves it.
 */
function hookStateDir() {
  return path.join(goal.goalDir(), ".hook");
}

/**
 * Stable, file-name-safe key for one turn. Keyed on the CHAT as well as the turn
 * id: Cursor can repeat a generation id across chats (a copied chat, a client
 * that numbers generations per session), and keyed on the turn alone one chat's
 * claim silently skipped the other chat's turn.
 */
function turnClaimName(conversationId, turnKey) {
  const hash = createHash("sha256").update(`${conversationId}\u0000${turnKey}`).digest("hex").slice(0, 24);
  return `${hash}.turn`;
}

/** Where the winning process publishes its answer for a turn. */
function turnAnswerName(conversationId, turnKey) {
  return turnClaimName(conversationId, turnKey).replace(/\.turn$/, ".answer.json");
}

/** Publish this turn's answer, so a losing process can echo it. */
function publishTurnAnswer(conversationId, turnKey, message) {
  if (!turnKey) return;
  const dir = hookStateDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, turnAnswerName(conversationId, turnKey));
    if (message) fs.writeFileSync(file, JSON.stringify({ message }), { flag: "w" });
    else fs.writeFileSync(file, JSON.stringify({ message: "" }), { flag: "w" });
  } catch { /* publishing is best-effort */ }
}

/**
 * After losing the claim, wait for the winner's answer and return it.
 *
 * Cursor keeps one stop response, and the loser's empty `{}` winning is what
 * silenced a live goal. Being synchronous (the stop hook must finish in-process),
 * this polls the answer file with a bounded budget: long enough for a judge call to
 * land, short enough to stay inside Cursor's timeout. Returns null when no answer
 * was published, so the caller can judge instead of pretending there was none.
 */
function waitForTurnAnswer(conversationId, turnKey, { waitMs = 240000, stepMs = 150 } = {}) {
  if (!turnKey) return null;
  const file = path.join(hookStateDir(), turnAnswerName(conversationId, turnKey));
  const started = Date.now();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() - started < waitMs) {
    try {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (doc && typeof doc.message === "string") return doc.message;
    } catch { /* not published yet */ }
    Atomics.wait(sleeper, 0, 0, stepMs); // a real synchronous sleep
  }
  return null;
}

/**
 * Claim one turn before judging it, atomically, across processes.
 *
 * Cursor can hand the same stop to two hook processes (observed live: two
 * invocations 38 ms apart, both judged, one generation answered twice). A
 * `wx` create is the one primitive that decides a winner without a read-then-
 * write gap: the winner judges and injects, the loser returns {}.
 *
 * The marker survives a failed judge on purpose: the turn was answered, and a
 * retry of the same stop must not queue a second prompt. Markers older than the
 * jwt-shaped life of a chat are pruned so the folder stays small.
 */
function claimTurn(conversationId, turnKey) {
  if (!turnKey) return true; // no identity: the client sent no turn id, so there is nothing to dedupe
  const dir = hookStateDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { return true; }
  const file = path.join(dir, turnClaimName(conversationId, turnKey));
  try {
    fs.writeFileSync(file, `${conversationId}\t${turnKey}`, { flag: "wx" });
    pruneClaims(dir);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    return true; // an unwritable marker must not stop a legitimate turn
  }
}

/** Keep the claim folder bounded: drop markers nobody could repeat against. */
function pruneClaims(dir) {  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith(".turn")); } catch { return; }
  if (names.length < 200) return;
  const now = Date.now();
  let dropped = 0;
  for (const name of names) {
    try {
      if (now - fs.statSync(path.join(dir, name)).mtimeMs > 6 * 3600 * 1000) { fs.rmSync(path.join(dir, name), { force: true }); dropped += 1; }
    } catch { /* another process pruned it */ }
  }
  // A hard ceiling as well as an age: a long-lived chat can mint more than one
  // claim a second, and if the clock never advances past the age rule (or a
  // proof writes old-mtime markers) the folder must still not grow without bound.
  // Drop the oldest beyond a generous cap; a turn old enough to fall out is far
  // past any retry Cursor would send.
  if (names.length - dropped >= 2000) {
    let remaining = [];
    try { remaining = fs.readdirSync(dir).filter((n) => n.endsWith(".turn")); } catch { return; }
    const byAge = remaining.map((n) => ({ n, m: (() => { try { return fs.statSync(path.join(dir, n)).mtimeMs; } catch { return 0; } })() })).sort((a, b) => a.m - b.m);
    for (const { n } of byAge.slice(0, byAge.length - 2000)) {
      try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* gone */ }
    }
  }
}

/** The injection ledger: one line per prompt the hook actually emitted. */
function injectionLedger() {
  return path.join(hookStateDir(), "injected.log");
}

/** How many prompts this chat received in the last hour. */
export function injectionsLastHour(conversationId, now = Date.now()) {
  const file = injectionLedger();
  let rows = [];
  try { rows = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean); } catch { return 0; }
  const windowStart = now - 3600 * 1000;
  let count = 0;
  for (const row of rows) {
    const [at, chat] = row.split("\t");
    if (chat === String(conversationId) && Number(at) >= windowStart) count += 1;
  }
  return count;
}

/** Record one emitted prompt, and keep the ledger short. */
function noteInjection(conversationId, now = Date.now()) {
  const file = injectionLedger();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${now}\t${String(conversationId)}\n`, "utf8");
    const size = fs.statSync(file).size;
    if (size > 256 * 1024) {
      const rows = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).slice(-1000);
      fs.writeFileSync(file, `${rows.join("\n")}\n`, "utf8");
    }
  } catch { /* a ledger is best-effort; the loop_count cap still applies */ }
}

/**
 * Is this judge failure the provider running out of quota (rather than a broken
 * judge)? The distinction is the owner's, not an implementation detail: a quota
 * failure is nobody's fault, happens to the whole account, and comes back on its
 * own, so the goal must not burn its "three failures then pause" budget on it and
 * the owner must be told which provider ran out and when it resets.
 *
 * Two shapes are recognised. The transports Flash controls answer with a
 * `limitNotice` sentence ("... hit its weekly usage limit (quota exceeded; resets
 * at 3:00 PM, in 4 h). No other saved Claude account has room: ..."), which
 * carries the reset time. A raw provider error carries only a code and a type
 * (`HTTP 429 ... rate_limit_error`, `402 ... balance is too low`), which names
 * the provider but no reset; the caller says so plainly instead of inventing one.
 */
export function judgeQuotaFailure(text) {
  const s = String(text ?? "");
  if (!s.trim()) return null;
  const resetAt = (() => {
    // "resets at <clock>, in <duration>" (limitNotice), and the ISO shapes some
    // providers send.
    const clock = /resets?\s+at\s+([^;,.)]{2,40}?)(?:,\s*in\s+([^.)]{1,30}))?[.)]/i.exec(s);
    if (clock) return { at: clock[1].trim(), in: (clock[2] || "").trim() };
    const iso = /\breset\w*[^0-9]{0,8}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z?)/i.exec(s);
    if (iso) return { at: iso[1], in: "" };
    const epoch = /\breset\w*[^0-9]{0,8}(\d{10,13})\b/i.exec(s);
    if (epoch) return { at: new Date(Number(epoch[1].length > 10 ? epoch[1] : `${epoch[1]}000`)).toISOString(), in: "" };
    return null;
  })();
  const notice = /quota exceeded/i.test(s) && /\b(usage limit|usage limits|no api credit|balance)/i.test(s);
  const raw = [
    /\bHTTP\s*(429|402)\b/i,
    // A bare `402` in a provider message is a payment/quota answer. The live case was
    // "402 Your OpenCode Go limit is used up. Extra usage is on, but your balance is
    // too low" - no "HTTP", so the old rule missed it and a dead judge left the goal
    // looking active for hours.
    /\b402\b/,
    /\brate_limit_error\b|\binsufficient_quota\b|\bcredit balance is too low\b/i,
    /\b(weekly|daily|monthly|five[- ]hour|5[- ]hour)\s+(usage\s+)?limit\b/i,
    /\b(usage|rate|quota)\s+limit\s+(reached|exceeded|hit)\b/i,
    // "your OpenCode Go limit is used up", "limit exhausted", "out of credit".
    /\blimit\s+(is\s+)?(used up|exhausted|reached)\b/i,
    /\b(used up|exhausted)\b[^.]{0,40}\b(limit|quota|credit|balance)\b/i,
    /\b(balance|credit)\b[^.]{0,30}\b(is\s+)?(too low|empty|exhausted|zero)\b/i,
    /\binsufficient\s+(credit|credits|funds|balance)\b/i,
    /\bout of (credit|credits|quota)\b/i,
  ].some((re) => re.test(s));
  if (!notice && !raw) return null;
  // A failure that also says the judge itself is broken is not a clean quota
  // answer; keep it a judge error. (`judge exited 2:` is the hook's own wrapper,
  // not the judge's complaint, so it is stripped before this check - leaving it in
  // let the wrapper's "exited" mask a real 402 underneath.)
  const body = s.replace(/judge exited \d+:\s*/i, "");
  if (/\bnot a verdict\b|\bjudge failed to start\b|\bENOENT\b/i.test(body)) return null;
  const provider = /anthropic|claude/i.test(s) ? "Claude"
    : /deepseek|opencode|\bgo\b\s+limit/i.test(s) ? "DeepSeek"
      // An Anthropic-shaped error body names no product, but `rate_limit_error`
      // is Anthropic's own type string, so it is named rather than left generic.
      : /rate_limit_error|anthropic-ratelimit/i.test(s) ? "Claude"
        : "";
  const status = (/\bHTTP\s*(\d{3})/i.exec(s) || [])[1] || (/\b402\b/.test(s) ? "402" : /402|balance|credit/i.test(s) ? "402" : "429");
  const window = (/weekly\b/i.test(s) ? "weekly"
    : /\b(five|5)[- ]hour\b/i.test(s) ? "five-hour"
      : /monthly\b/i.test(s) ? "monthly"
        : "usage") + " limit";
  return { provider, window, status, resetAt, unfunded: /no api credit|credit balance is too low|insufficient (credit|credits|funds|balance)/i.test(s) && !resetAt };
}

export function runOnce(options = {}) {
  const result = runOnceCore(options);
  // Publish this turn's answer so a SECOND hook process handed the same stop can
  // echo it. Cursor keeps one stop response, so the loser answering {} while the
  // winner answered 2310 chars is what silenced a live goal; with the answer
  // published, either process returns the same prompt.
  try {
    const chat = String(options?.conversationId ?? "");
    const gen = String(options?.payload?.generation_id ?? "").trim();
    if (chat && gen) publishTurnAnswer(chat, gen, String(result?.followup_message ?? ""));
  } catch { /* publishing is best-effort */ }
  return result;
}

function runOnceCore({ conversationId, payload, judgeCmd } = {}) {
  const chat = String(conversationId ?? "");
  let current = goal.readGoal(chat);
  if (!current) return { followup_message: "" };
  if (current.status !== "active") {
    // The owner chose the strict rule: a stop pauses the goal until they resume it
    // explicitly (`/goal resume`). Nothing here may lift a pause automatically.
    //
    // A goal that is not active must still leave a trace of WHY this turn was not
    // answered. Returning silently made a paused goal indistinguishable from a
    // dead hook: the owner saw two invocations and nothing else, and could not tell
    // whether the system was broken.
    const why =
      current.status === "paused"
        ? `paused${current.stoppedReason ? ` (${current.stoppedReason})` : current.pausedReason ? ` (${current.pausedReason})` : ""}; resume with /goal resume`
        : current.status;
    goal.recordSkip(chat, `goal is ${why}`);
    return { followup_message: "" };
  }
  // One goal per session, as in Claude Code: a goal already driven by another
  // conversation is not judged here, so a second chat cannot inherit it.
  if (!goal.mayDrive(current, chat)) return { followup_message: "" };
  // A goal belongs to a project. If this chat is opened on a different one, the goal
  // is not judged here at all - that is how a Secondman goal reached a bloupsie chat.
  //
  // An UNSTAMPED goal adopts the workspace it is first driven from, instead of
  // matching everything. Goals created before this fix carry no workspace, and
  // treating "unknown" as a wildcard is exactly what let a pricing goal drive the
  // Flash repository. Adopting once keeps such a goal working in the project it
  // actually runs in, while closing the hole from then on.
  const here = workspaceOf(payload);
  const theirs = current.boundWorkspace || current.workspace;
  if (!goal.normalizeWorkspace(theirs) && goal.normalizeWorkspace(here)) {
    current = goal.bindWorkspace(chat, here) || current;
  } else if (!goal.sameWorkspace(theirs, here)) {
    goal.recordSkip(chat, "another project");
    return { followup_message: "" };
  }
  // The owner stopping the generation is an instruction: go quiet now, and stay
  // quiet until they resume. Saying "not met, continue" after a manual stop is
  // exactly the loop the owner had to fight with STOP.
  //
  // This must run BEFORE the unfinished-turn guard below. An aborted turn is the
  // commonest shape a manual stop takes, and the guard used to swallow it as a
  // mere "skip" - leaving the goal active, so the next clean turn injected again.
  // An ERROR is different: it was not the owner's decision, so it only skips and
  // the goal keeps going. `detectUserStop` draws that line.
  const stopped = detectUserStop(payload);
  if (stopped) {
    goal.noteUserStop(chat, stopped);
    return { followup_message: "" };
  }
  // An errored turn is not a place to start the next one - injecting there is what
  // cut a generation off mid-sentence - but it is not a stop either, so the goal
  // stays active and the next clean turn drives it.
  const turnState = turnStateOf(payload);
  if (turnState !== "ok") {
    goal.recordSkip(chat, `turn ${turnState}`);
    return { followup_message: "" };
  }
  const turn = turnTextFrom(payload);
  // WAITING is the JUDGE's answer, not a regex guess - see the note in
  // `evaluatorPrompt`. `waitingForBackground` is kept only as a fallback for when the
  // judge cannot be reached at all, because a heuristic that decides whether to stay
  // silent must never be the primary path.
  // A turn that ended by handing work to subagents, background tasks or a running
  // process is WAITING, not unfinished. Prompting it here is what produced
  // "I'll continue when the subagents come back" followed by an interrupt. Only
  // the NEWEST turn can be waiting; an older turn's "build still running" must
  // not silence the turn that just finished.
  //
  // The judge answers "is this turn waiting?"; see the verdict handling below.
  //
  // Cursor's `loop_count` does NOT cap a goal. Live: a Secondman chat sat at exactly
  // 25 for 88 minutes with no judge at all - three "loop_count 25" skips, 0 prompts in
  // the last hour, 16 all day. The counter stops climbing when Cursor's own loop
  // machinery gives up, so treating "value >= 25" as "budget spent" was a permanent
  // stop, not a cap. A run is bounded by the prompt LEDGER instead
  // (`MAX_FOLLOWUPS_PER_HOUR`, counted from prompts actually emitted), which cannot be
  // confused by a client's counter.
  // One follow-up per turn. `generation_id` identifies the turn; `session_id`
  // identifies the chat and repeats across every turn, so it is never the key
  // (using it made a goal answer once per chat and then go silent). With no id at
  // all there is nothing to dedupe on, and each stop is judged on its own.
  const generation = String(payload?.generation_id ?? "").trim();
  const turnKey = generation || String(payload?.session_id ?? "").trim();
  if (generation && current.lastTurnKey === generation) {
    goal.recordSkip(chat, "same turn already answered");
    return { followup_message: "" };
  }
  // Bound one continuous run: however the client numbers its loops (a repeat of
  // 0, a missing counter, an older client), a chat cannot receive more than
  // MAX_FOLLOWUPS_PER_HOUR prompts. The ledger counts what was actually emitted.
  const recent = injectionsLastHour(chat);
  if (recent >= MAX_FOLLOWUPS_PER_HOUR) {
    goal.recordSkip(chat, `${recent} prompts in the last hour`);
    return { followup_message: "" };
  }
  // Claim the turn BEFORE the judge: a second process handed the same stop must
  // lose here, not after both have judged and both have injected.
  //
  // The loser must NOT answer {} - Cursor keeps ONE stop response, and the empty
  // one winning is exactly what silenced the goal (observed: two processes 2 ms
  // apart, one answering 0 chars, one 2310; the 0 won). So the loser waits for the
  // winner to publish its answer and echoes it, making either process a valid
  // answer. If the winner dies without publishing, the loser judges instead.
  if (!claimTurn(chat, generation)) {
    const relayed = waitForTurnAnswer(chat, generation);
    if (relayed !== null) {
      // Do NOT write a skip on the goal: this process is not the owner of the turn,
      // and "relayed the winning process's answer" overwrote the real skipReason on
      // the goal record - it masked why a turn had been quiet.
      return { followup_message: relayed };
    }
    // Do NOT record a skip here either, for the same reason: the winner's own writer
    // decides what the goal says about this turn.
    // fall through and judge this turn ourselves
  }
  // Claim the goal on the first judgement: from now on only this chat drives it.
  if (!current.boundConversationId) current = goal.bindGoal(chat) || current;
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
    const reason = error instanceof Error ? error.message : String(error);
    // Out of quota is not a broken judge. Record it as its own kind so `status`
    // can tell the owner which provider ran out and when it resets, so it does
    // not spend the "three failures then pause" budget that exists for a judge
    // that is actually broken, and so the agent is never told it is their fault.
    const quota = judgeQuotaFailure(reason);
    if (quota) {
      // A quota-looking message is not enough to declare the PROVIDER exhausted.
      // It only justifies a pause when EVERY account was tried and every one of them
      // failed on quota. Live: a goal paused reporting "the DeepSeek provider hit its
      // usage limit" after 43 s, when the truth was that three dead accounts were
      // tried first and the budget ran out before two healthy ones - the owner was
      // told nothing could work while most of it could.
      //
      // `askJudge` attaches `allQuota` when the failure came from the ROW LOOP.
      // Three states, and they mean different things:
      //   true      - every row was tried and every one failed on quota. Pause.
      //   false     - the row loop ran but stopped early (budget), so healthy
      //               rows may exist. Do NOT claim the provider is exhausted.
      //   undefined - no row loop ran at all. That is the single-account
      //               providers (the Claude subprocess judge, a transport
      //               failure): there are no other accounts to try, so a quota
      //               message IS the provider being out. Treat it as exhausted.
      // A first version required `=== true`, which silently stopped the Claude
      // judge from ever pausing on quota. That is the same class of bug as the
      // original over-report; only the direction changed.
      const rowLoopRan = error?.allQuota === true || error?.allQuota === false;
      const sawEveryRow = error?.allQuota === true;
      if (rowLoopRan && !sawEveryRow) {
        // The row loop ran but did not reach every account: not a provider
        // exhaustion. Record it as an ordinary failure, say plainly which rows
        // were tried, and let the next turn try again.
        const detail = Array.isArray(error?.outcomes) && error.outcomes.length
          ? ` (tried ${error.outcomes.map((o) => `${o.tail}=${o.status}`).join(", ")} of ${error.rows} accounts)`
          : "";
        const after = goal.recordFailure(chat, `judge could not reach a working account${detail}: ${reason}`);
        const message = after?.status === "paused" ? goal.followupFor(after) : "";
        if (message) noteInjection(chat);
        return { followup_message: message };
      }
      const after = goal.recordQuotaFailure(chat, { ...quota, reason });
      const message = goal.followupFor(after);
      if (message) noteInjection(chat);
      return { followup_message: message };
    }
    const after = goal.recordFailure(chat, reason);
    const message = after?.status === "paused" ? goal.followupFor(after) : "";
    if (message) noteInjection(chat);
    return { followup_message: message };
  }
  // The judge answered, including whether the turn is WAITING. Trust it: it read the
  // same turn, and it reads intent rather than phrasing. A waiting turn is left alone
  // (prompting it would interrupt work in flight), but not for ever - the streak
  // escalation below means a chat stuck on the same wait is asked for a status report
  // instead of being silenced indefinitely.
  const sentence = (String(newestTurnText(assistantTurnText(payload))).match(/[^.!?\n]*\bwait/i)?.[0]
    || String(newestTurnText(assistantTurnText(payload))))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  const phase = verdict?.phase === "waiting"
    ? "waiting"
    // Fallback ONLY when the judge gave no phase at all (an older answer shape):
    // a heuristic must never override a judge that actually read the turn.
    : verdict?.phase === undefined ? (waitingForBackground(newestTurnText(assistantTurnText(payload))) ? "waiting" : "working") : "working";
  if (phase === "waiting") {
    const streak = goal.recordWaitingSkip(chat, sentence);
    const skips = Number(streak?.count || 0);
    // A waiting turn is NOT a judgement: it must not advance turnsEvaluated. Record
    // the skip only, or a long soak counts more judged turns than turns existed.
    //
    // A waiting turn also wins over the loop cap: the client's counter must not turn
    // a goal that is legitimately waiting into a silent skip.
    if (skips >= WAITING_SKIP_LIMIT) {
      goal.resetWaitingSkips(chat);
      noteInjection(chat);
      return {
        followup_message:
          `The goal is still open and the last few turns ended the same way, waiting on the same background work.\n\n`
          + `Report your status in one short paragraph: what is actually running right now, what has finished, `
          + `and what you will do next in this very turn. If nothing is running, continue the work now.`,
      };
    }
    return { followup_message: "" };
  }
  // The turn was WORKING, so the streak is broken: the goal is moving again.
  goal.resetWaitingSkips(chat);
  const after = goal.recordVerdict(chat, verdict, { turnKey });
  // Finished goals report once; active goals get the next turn.
  const message = goal.followupFor(after);
  if (message) noteInjection(chat);
  return { followup_message: message };
}

/**
 * The newest turn alone, from the `=== turn (...) ===` blocks `turnTextFrom`
 * builds. A payload that is plain text (or a single turn) is returned unchanged.
 */
export function newestTurnText(turnText) {
  const text = String(turnText ?? "");
  const at = text.lastIndexOf("=== turn (");
  return at < 0 ? text : text.slice(at);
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
  // The guard exists so a goal does not interrupt a turn that handed work to
  // something that will come back on its own. It must fire ONLY on a present or
  // future signal.
  //
  // Live failure: a Secondman chat went silent for 45+ minutes, and the log showed
  // four consecutive skips whose reasons were the agent REPORTING finished workers -
  // "worker shipped ... both verified", "worker's null is sound", "worker returned
  // with 8 complete". The old patterns matched a bare `is` and `complete`, so any
  // sentence mentioning a worker silenced the goal. A past-tense report is the
  // opposite of waiting: the work came back.
  const PAST_REPORT =
    /\b(worker|agent|job|task|sub-?agent)s?\b[^.]{0,40}\b(shipped|returned|finished|completed|reported|delivered|came back|landed|verified|done)\b/i;
  // A promise about the future cannot be a past-tense report, even when it names a
  // verb like "finish": "The subagents will report back when they finish" is waiting.
  const FUTURE_PROMISE =
    /\b(will|going to|once|when|after|until)\b[^.]{0,60}\b(report(?:s|ed)? back|notify|come back|return|finish|complete|land|done)\b/i;
  // Only EXTERNAL work counts as running: "the build", "the tests", "the fan-out".
  // "I'm still working on the parser" is the agent's own progress and must not
  // silence the goal - that was the second half of the same live failure.
  //
  // `now` was in this set and broke a live goal: the agent wrote "Now updating the
  // audit and state, then running the checks", which reads as "now ... running" and
  // silenced the goal while it was describing its OWN next action. `now` is a
  // transition word, not evidence of external work, so it is gone.
  const FUTURE_SIGNAL =
    /\b(still|currently)\b[^.]{0,40}\b(running|in progress|building|processing|compiling|working)\b/i;
  const OWN_PROGRESS = /\bI(?:'m| am| was| have been)\b[^.]{0,30}\b(still\s+)?(working|writing|reading|checking|reviewing)\b/i;
  // "then running X", "about to run", "next I'll run" is the agent's own plan.
  const OWN_NEXT_STEP =
    /\b(then|about to|next|going to|gonna)\b[^.]{0,40}\b(run|runs|running|update|updating|write|writing|check|checking|fix|fixing|read|reading|test|testing)\b/i;  const patterns = [
    // "waiting on/waiting for" something is the clearest present-tense form.
    /\b(wait|waiting|waits)\b\s*(?:on|for)\b[^.]{0,80}\b(sub-?agents?|background|tasks?|jobs?|workers?|process(?:es)?|runs?|builds?|tests?|fan-?out)\b/i,
    // An explicit promise to continue later, tied to a return.
    /\bI(?:'ll| will)\s+(continue|resume|pick (?:this )?up)\b[^.]{0,80}\b(after|when|once)\b/i,
    // "continue after the fan-out lands" / "resume once the harvest returns".
    /\b(continue|resume|proceed)\b[^.]{0,40}\b(after|when|once|until)\b[^.]{0,60}\b(lands?|landed|returns?|finishes?|completes?|is done|comes back)\b/i,
    /\b(once|when|after)\b[^.]{0,60}\b(sub-?agents?|background|tasks?|jobs?|fan-?out|workers?)\b[^.]{0,40}\b(come back|return|finish|complete|done|report|lands?|landed|notify)\b/i,
    // Something EXTERNAL is still running, stated in the present.
    FUTURE_SIGNAL,
    /\bleft (?:it )?running\b|\brunning in the background\b|\basynchronously\b/i,
    // The turn handed work off and expects a report back.
    /\b(sub-?agents?|background tasks?|background jobs?|workers?)\b[^.]{0,60}\b(are|is)\b[^.]{0,20}\b(still|running|working)\b/i,
    // A plural subject that WILL report back: "the subagents will report back when
    // they finish". Requiring "are/is" missed this, and it is the clearest statement
    // of waiting there is.
    /\b(sub-?agents?|background tasks?|background jobs?|workers?|jobs?|tasks?)\b[^.]{0,40}\b(will|are going to|should)\b[^.]{0,40}\b(report(?:s|ed)? back|notify|return|come back|finish|complete|land)\b/i,
    /\b(they|those|the (?:agents?|workers?|jobs?|tasks?))\b[^.]{0,40}\b(report back|notify me|ping me|check back)\b/i,
    /\b(kick(?:ed|ing)? off|launch(?:ed|ing)?|spawn(?:ed|ing)?)\b[^.]{0,60}\b(fan-?out|sub-?agents?|background|parallel (?:agents?|workers?))\b[^.]{0,80}\b(will|once|when|after|continue)\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (!m) continue;
    // The agent describing its own next action ("then running the checks") is never
    // waiting on something external - it is about to do the work itself.
    if (OWN_NEXT_STEP.test(text) && !FUTURE_PROMISE.test(text)) return "";
    // A match inside a past-tense report of work that already came back is not
    // waiting, however present-tense the surrounding prose looks - unless the
    // sentence also promises a future return.
    if (PAST_REPORT.test(text) && !FUTURE_SIGNAL.test(text) && !FUTURE_PROMISE.test(text)) return "";
    // The agent describing its own work is not an external job: do not silence the
    // goal on "I'm still working on the parser".
    const external = /(build|test|suite|job|worker|agent|task|fan-?out|process|run|server|engine|deploy)/i.test(m[0]);
    if (OWN_PROGRESS.test(text) && !external) return "";
    // A bare "still working" with no external subject is the agent's own progress
    // too. The live failure included a fragment exactly like this, and matching it
    // stalled a real goal for 45 minutes.
    //
    // But a short match is fine when the sentence also promises a RETURN: "I'll
    // continue when they come back" is genuine waiting even though the matched span
    // is brief.
    const bare = /^(still|currently)?\s*(working|running|building|processing)\b/i;
    const hasReturnClause = /\b(when|once|after|until)\b[^.]{0,60}\b(come back|return|finish|complete|done|report|land|notify)\b/i.test(text)
      || /\b(continue|resume|proceed)\b[^.]{0,40}\b(after|when|once|until)\b/i.test(text);
    if (!external && !hasReturnClause && (bare.test(m[0].trim()) || m[0].trim().split(/\s+/).length <= 3)) return "";
    return m[0].replace(/\s+/g, " ").slice(0, 80);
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
  const record = transcriptTurnStatus(p);
  // The transcript is the authority, but its `status` alone cannot distinguish the
  // owner pressing Stop from an interruption (a new prompt sent mid-turn, a client
  // hiccup): Cursor records BOTH as an abort. Only the REASON names the owner.
  //
  // This used to pause on any abort, so an interrupted turn left the goal `paused`
  // with the reason "stopped by you" when the owner had done no such thing - and a
  // paused goal then went silent. Require the user-stop reason; without it an abort
  // is an interruption, which skips rather than pauses.
  if (transcriptSaysStopped(p)) return "turn stopped by the user";
  // The payload can carry the reason too, and often does when the transcript is
  // unreadable or absent - a stop must still be honoured then.
  const inline = String(p.error || p.reason || p.message || p.status_message || "").toLowerCase();
  if (inline && isOwnerStopText(inline)) return "turn stopped by the user";
  if (record === "aborted") return ""; // an interruption, not an instruction
  return "";
}

/** Does this text name the OWNER as the one who stopped? */
export function isOwnerStopText(text) {
  const s = String(text || "").toLowerCase();
  if (!s) return false;
  if (/(user|you).{0,24}(abort|stop|cancel|interrupt)/.test(s)) return true;
  if (/(abort|stop|cancel|interrupt)/.test(s) && /(manually|by the user|by user)/.test(s)) return true;
  return false;
}

/**
 * Does the newest end-of-turn record describe a user stop in its reason, even
 * though its status says "error"? Cursor writes any of:
 *   - `User aborted request`            (most common, 13 of 440 observed)
 *   - `user_stopped_generation`
 *   - `User aborted/interrupted manually.`
 * A usage limit or a provider error is NOT a user stop, even though it is the same
 * `status: "error"` shape.
 */
export function transcriptSaysStopped(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const target = String(p.transcript_path || "");
  if (!target) return false;
  const file = transcriptFileFrom(target, p);
  if (!file) return false;
  for (const o of rowsOf(file, 200000).slice().reverse()) {
    if (!o || o.type !== "turn_ended") continue;
    const reason = String(o.error || o.reason || o.message || "").toLowerCase();
    // The word "abort" must be about the user, not a provider aborting a request.
    if (/(user|you).{0,24}(abort|stop|cancel|interrupt)/.test(reason)) return true;
    if (/(abort|stop|cancel|interrupt)/.test(reason) && /(manually|by the user|by user)/.test(reason)) return true;
    return false;
  }
  return false;
}

/**
 * The status of the newest `turn_ended` record in the transcript the payload
 * points at. "" when there is none or it cannot be read.
 */
export function transcriptTurnStatus(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const target = String(p.transcript_path || "");
  if (!target) return "";
  const file = transcriptFileFrom(target, p);
  if (!file) return "";
  // The newest marker is whichever row it is: Cursor can append a stop marker
  // after a late tool result, more than a few lines back. Scan the whole window
  // (the last 200 KB) rather than a fixed number of rows.
  for (const o of rowsOf(file, 200000).slice().reverse()) {
    if (o && o.type === "turn_ended") return String(o.status || "").toLowerCase();
  }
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
  // A client that prefixes its own nouns ("aborted_by_user", "error_partial",
  // "user_cancelled", "gen_failed") is saying the same thing. Read the stems, so
  // a new status spelling cannot slip past the guard as "ok" and get a prompt
  // injected into a stopped or broken turn.
  if (/(^|_)(abort|cancel|interrupt|stopped_by|user_stop)/.test(s)) return "aborted";
  if (/(^|_)(error|fail|timeout|timed_out)/.test(s)) return "error";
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
