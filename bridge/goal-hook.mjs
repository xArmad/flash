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
  const after = goal.recordVerdict(conversationId, verdict);
  // Finished goals report once; active goals get the next turn.
  return { followup_message: goal.followupFor(after) };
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
