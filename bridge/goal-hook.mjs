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
 * prints the answer on stdout. Without it, the judge chosen for this chat
 * answers (goal-judge-chats/ override, else the global goal-judge.json),
 * through the same Flash endpoints a chat uses,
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
import { resolveJudgeConfig } from "./goal-judge-store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function positiveLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
/**
 * How many consecutive "waiting" skips before the hook asks for a status report.
 * A skip means no new turn, so a repeated waiting match used to silence a goal for
 * ever (a real 45-minute outage). Three is enough to be sure it is not a one-off.
 */
export const WAITING_SKIP_LIMIT = positiveLimit(process.env.FLASH_GOAL_WAITING_SKIPS, 3);
/**
 * The bound on one run: the prompts a goal may receive in a
 * rolling hour, whatever Cursor's `loop_count` says (an older client, or one
 * that repeats 0 forever, otherwise lets a goal prompt without end). Cursor's
 * enforced loop limit is null so a goal can run for days; this bounds a run.
 */
export const MAX_FOLLOWUPS_PER_HOUR = positiveLimit(process.env.FLASH_GOAL_MAX_FOLLOWUPS_PER_HOUR, 120);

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
  return { rows, cut: start > 0 };
}

/** The furthest back a window may walk to find a row start (a 200 MB row is not a transcript). */
const MAX_ROW_BACKSCAN = 64 * 1024 * 1024;

const isPrompt = (row) => String(row?.role || "").toLowerCase() === "user";
const hasWork = (turn) => turn.rows.some((row) => !isPrompt(row) && recordText(row));

/**
 * The turns in the newest `bytes` of a transcript, oldest first.
 *
 * Cursor marks the end of a turn with a `turn_ended` row, which can come after
 * the stop hook has run, so the last turn may still be open. Rows after an end
 * that no prompt opens are late rows of the turn that ended.
 */
function turnsIn(file, bytes = 400000) {
  let read;
  try {
    if (!fs.statSync(file).isFile()) return [];
    read = rowsOf(file, bytes);
  } catch {
    return [];
  }
  const turns = [];
  let rows = [];
  for (const row of read.rows) {
    if (row?.type !== "turn_ended") { rows.push(row); continue; }
    turns.push({ rows, status: row.status || "", reason: String(row.error || row.reason || row.message || "") });
    rows = [];
  }
  if (rows.length) {
    if (turns.length && !rows.some(isPrompt)) turns.at(-1).rows.push(...rows);
    else turns.push({ rows, status: "open", reason: "" });
  }
  if (turns.length) turns[0].cut = read.cut;
  return turns;
}

/** The newest turns in which the agent did something, as the judge reads them. */
export function turnsFromTranscript(file, { bytes = 400000, turns = 2 } = {}) {
  return turnsIn(file, bytes).filter(hasWork).slice(-Math.max(1, turns)).map((turn) => {
    const body = turn.rows.map(recordText).filter(Boolean).join("\n");
    return `=== turn (${turn.status}) ===\n${turn.cut ? `${goal.CUT_NOTE}\n` : ""}${body}`;
  }).join("\n\n");
}

/** What the agent itself wrote in the newest turn: no prompt, no tool call, no tool result. */
export function assistantWordsFromTranscript(file) {
  const turn = turnsIn(file).filter(hasWork).at(-1);
  return (turn?.rows || []).filter((row) => !isPrompt(row)).map(assistantWords).filter(Boolean).join("\n");
}

/** The transcript file the payload points at, or "". */
function transcriptOf(payload) {
  return typeof payload?.transcript_path === "string" ? transcriptFileFrom(payload.transcript_path, payload) : "";
}

/** The text a payload carries itself. */
function inlineText(payload) {
  if (typeof payload === "string") return payload;
  return ["transcript", "text", "response", "final_message"]
    .map((key) => payload?.[key])
    .find((value) => typeof value === "string" && value.trim()) || "";
}

function payloadText(payload, readRow, readFile) {
  const inline = inlineText(payload);
  if (inline) return inline;
  if (Array.isArray(payload?.messages) && payload.messages.length) return messagesText(payload.messages, readRow);
  const file = transcriptOf(payload);
  return file ? readFile(file) : "";
}

/** The agent's own words for this turn; text the payload carries counts as its words. */
export function assistantTurnText(payload) {
  return payloadText(payload, assistantWords, assistantWordsFromTranscript);
}

/** Everything the turn surfaced, from whatever the hook gave us. */
export function turnTextFrom(payload) {
  return payloadText(payload, recordText, transcriptTail);
}

/** The tool calls of the newest turn, or undefined when no transcript says. */
function turnActions(payload) {
  const file = transcriptOf(payload);
  const turn = file ? turnsIn(file).filter(hasWork).at(-1) : null;
  return turn?.rows
    .flatMap((row) => row?.message?.content ?? row?.content ?? [])
    .filter((block) => block?.type === "tool_use")
    .map((block) => [block.name, block.input]);
}

/**
 * The readable part of a `messages` array: the finished agent turns, without the
 * user's newest prompt. A stop payload may include the whole conversation, and
 * the last row then is the prompt the agent is answering - reading it is the
 * "judge read the USER's brand-new prompt" failure.
 */
function messagesText(messages, read) {
  const rows = messages.filter((m) => m && typeof m === "object");
  const assistant = rows.filter((m) => /assistant|agent|model/i.test(String(m.role || "")));
  // The agent's finished words, never the prompt it is answering. With no agent
  // row at all, the older rows are still the only evidence there is.
  const picked = assistant.length ? assistant : rows.length > 1 ? rows.slice(0, -1) : rows;
  return picked.map((m) => read(m)).filter(Boolean).slice(-2).join("\n\n");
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
  // Node's warnings and goal-ask's machine lines come first and used to fill
  // the stored reason, so the real one was cut off.
  const said = String(res.stderr || "")
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^\(node:\d+\)|^\(Use `node |^goal-ask (verdict|usage):/.test(line))
    .join(" ");
  const error = new Error(`judge exited ${res.status}: ${said.slice(0, 400)}`);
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

/** "exe arg arg" as an argv; `exe` may be quoted or hold spaces. */
function splitCommand(text) {
  const parts = (text.match(/"[^"]*"|\S+/g) || []).map((part) => part.replace(/^"|"$/g, ""));
  // The longest start that is a file, so C:\Program Files\nodejs\node.exe stays whole.
  for (let take = parts.length; take > 1; take -= 1) {
    const exe = parts.slice(0, take).join(" ");
    if (fs.existsSync(exe)) return [exe, ...parts.slice(take)];
  }
  return parts;
}

/** The argv that answers: an explicit command, else the judge chosen for this chat (or global). */
function judgeArgv(judgeCmd, conversationId) {
  const custom = judgeCmd ?? process.env.FLASH_GOAL_JUDGE;
  if (Array.isArray(custom)) return custom;
  if (custom) return splitCommand(custom);
  // Beside the goals, so a sandboxed run never reads the owner's live choice.
  const baseDir = path.dirname(goal.goalDir());
  const cfg = resolveJudgeConfig(conversationId, { baseDir });
  const args = [path.join(HERE, "goal-ask.mjs"), "--model", cfg.model];
  if (cfg.judge !== "claude") args.push(`--${cfg.judge}`);
  // goal-ask refuses a level the judge does not know, which failed every check
  // while a hand-written "medium" was stored.
  const effort = usableEffort(cfg.effort, cfg.judge, cfg.model);
  if (effort) args.push("--effort", effort);
  return [process.execPath, ...args];
}

/** Ask the judge. Returns {met, impossible, phase, reason, tokens} or throws. */
export function askJudge(prompt, judgeCmd, conversationId = "") {
  const timeout = Number(process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS) || 120000;
  const [exe, ...args] = judgeArgv(judgeCmd, conversationId);
  const res = spawnSync(exe, args, { input: prompt, encoding: "utf8", timeout, windowsHide: true });
  if (res.error?.code === "ETIMEDOUT") throw new Error(`the judge did not answer within ${Math.round(timeout / 1000)} s`);
  if (res.error) throw new Error(`judge failed to start: ${res.error.message}`);
  if (res.status !== 0) throw judgeExitError(res);
  const verdict = goal.parseVerdict(res.stdout);
  if (!verdict) throw new Error(`judge answer is not a verdict: ${String(res.stdout).slice(0, 200)}`);
  const usage = /goal-ask usage: \{"tokens":(\d+)/.exec(res.stderr || "");
  if (usage) verdict.tokens = Number(usage[1]);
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

/** How many prompts this chat received in the last hour, or after `since` if that is later. */
export function injectionsLastHour(conversationId, now = Date.now(), since = 0) {
  const file = injectionLedger();
  let rows = [];
  try { rows = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean); } catch { return 0; }
  const windowStart = Math.max(now - 3600 * 1000, Number(since) || 0);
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
  } catch { /* a ledger is best-effort */ }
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

const SILENT = Object.freeze({ followup_message: "" });

/** Send `message` as the next turn. */
function say(chat, message) {
  if (!message) return SILENT;
  noteInjection(chat);
  return { followup_message: message };
}

/**
 * One stop, in this order: whose goal it is, whether the owner stopped it,
 * whether this turn was answered already, the hourly bound, then the judge.
 *
 * The hook runs only when a turn ends, so an empty answer ends the run. It is
 * given only when nobody should be prompted; anything that goes wrong either
 * sends the next turn or pauses the goal in the chat.
 */
function runOnceCore({ conversationId, payload, judgeCmd } = {}) {
  const chat = String(conversationId ?? "");
  let current = goal.readGoal(chat);
  if (!current) return SILENT;
  const skip = (reason) => { goal.recordSkip(chat, reason); return SILENT; };
  // Only the owner lifts a pause, except one for the judge's quota: that goal
  // goes on once the judge answers.
  const quotaPaused = goal.awaitsJudge(current);
  if (current.status !== "active" && !quotaPaused) {
    const why = current.stoppedReason || current.pausedReason;
    return skip(current.status === "paused"
      ? `goal is paused${why ? ` (${why})` : ""}; resume with /goal resume`
      : `goal is ${current.status}`);
  }
  if (!goal.mayDrive(current, chat)) return SILENT;
  const here = workspaceOf(payload);
  const theirs = current.boundWorkspace || current.workspace;
  // A goal that knows no project takes the one it is first driven from. Counting
  // "unknown" as a match let a pricing goal drive the Flash repository.
  if (!goal.normalizeWorkspace(theirs) && goal.normalizeWorkspace(here)) {
    current = goal.bindWorkspace(chat, here) || current;
  } else if (!goal.sameWorkspace(theirs, here)) {
    return skip("another project");
  }

  const stopped = detectUserStop(payload);
  if (stopped) {
    goal.noteUserStop(chat, stopped);
    return SILENT;
  }
  const ended = turnStateOf(payload);
  if (ended === "aborted") return skip("turn aborted");
  // Cursor calls this "aborted" nearly always, but once it said "error". The
  // turn that answers the owner's message drives the goal on.
  if (ended === "error" && newestEndReason(payload) === "new_message_submitted") return skip("the owner sent a message");

  // `generation_id` names the turn. `session_id` names the chat and repeats on
  // every turn: used to tell turns apart, it silenced a goal after one answer.
  const generation = String(payload?.generation_id ?? "").trim();
  const turnKey = generation || String(payload?.session_id ?? "").trim();
  if (generation && current.lastTurnKey === generation) return skip("same turn already answered");
  // Cursor can hand one stop to two hook processes and keeps one answer. An
  // empty one has won before, so the second waits and repeats the first's; if
  // the first died without an answer, the second goes on.
  if (!claimTurn(chat, generation)) {
    const relayed = waitForTurnAnswer(chat, generation);
    if (relayed !== null) return { followup_message: relayed };
  }

  // Cursor's `loop_count` is not a budget: it stops counting when Cursor's own
  // loop gives up, and a goal that trusted it sat silent for 88 minutes.
  const recent = injectionsLastHour(chat, Date.now(), current.resumedAt);
  if (!quotaPaused && recent >= MAX_FOLLOWUPS_PER_HOUR) {
    return say(chat, goal.followupFor(goal.pauseGoal(chat, `${recent} prompts in the last hour, the most one goal may send; /goal resume starts a new count`)));
  }
  if (ended === "error") {
    return quotaPaused ? skip("turn error") : say(chat, goal.followupFor(goal.recordTurnError(chat, { turnKey })));
  }

  // From the first judgement on, only this chat drives the goal.
  if (!current.boundConversationId) current = goal.bindGoal(chat) || current;
  const turn = String(turnTextFrom(payload) || "").trim() || goal.evidenceText(current);
  let verdict;
  try {
    verdict = askJudge(goal.evaluatorPrompt(current, turn), judgeCmd, chat);
  } catch (error) {
    return judgeFailed(chat, error, { turnKey, quotaPaused });
  }
  if (quotaPaused && !goal.resumeGoal(chat, { after: "judge-quota" })) return SILENT;

  // Whether the turn waits for something is the judge's answer; the phrase list
  // stands in only for a judge that does not say.
  const words = newestTurnText(assistantTurnText(payload));
  const waiting = !verdict.met && !verdict.impossible
    && (verdict.phase ? verdict.phase === "waiting" : Boolean(waitingForBackground(words)));
  if (!waiting) {
    return say(chat, goal.followupFor(goal.recordVerdict(chat, verdict, { turnKey, actions: turnActions(payload) })));
  }
  // A prompt would interrupt the work it waits for, but the same wait again and
  // again is asked about: one silenced a chat for 45 minutes.
  const sentence = (words.match(/[^.!?\n]*\bwait[^.!?\n]*/i)?.[0] || words).replace(/\s+/g, " ").trim();
  const streak = goal.recordWaitingSkip(chat, sentence);
  if (Number(streak?.count || 0) < WAITING_SKIP_LIMIT) return SILENT;
  goal.resetWaitingSkips(chat);
  return say(
    chat,
    `The goal is still open and the last few turns ended the same way, waiting on the same background work.\n\n`
      + `Report your status in one short paragraph: what is actually running right now, what has finished, `
      + `and what you will do next in this very turn. If nothing is running, continue the work now.`,
  );
}

/**
 * The judge gave no verdict. A provider that is out of quota pauses the goal at
 * once, since only waiting helps. Anything else sends the next turn unchecked,
 * and three in a row pause the goal.
 */
function judgeFailed(chat, error, { turnKey, quotaPaused }) {
  if (quotaPaused) {
    goal.recordSkip(chat, "the judge still cannot answer");
    return SILENT;
  }
  const reason = error instanceof Error ? error.message : String(error);
  const quota = judgeQuotaFailure(reason);
  // Where there are accounts to try, only all of them being out is the provider
  // being out: one refusal paused a goal while two accounts were healthy.
  const accounts = Number(error?.rows) || 0;
  if (quota && (error?.allQuota || !accounts)) {
    return say(chat, goal.followupFor(goal.recordQuotaFailure(chat, quota, { turnKey })));
  }
  const tried = quota ? (error.outcomes || []).map((o) => `${o.tail}=${o.status}`).join(", ") : "";
  const detail = tried ? ` (tried ${tried} of ${accounts} accounts)` : "";
  const why = quota ? `judge could not reach a working account${detail}: ${reason}` : reason;
  return say(chat, goal.followupFor(goal.recordFailure(chat, why, { turnKey })));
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
 * Did the owner stop this generation? Cursor records a Stop and an interrupted
 * turn alike as an abort; only the reason tells them apart.
 */
export function detectUserStop(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const inline = p.error || p.reason || p.message || p.status_message;
  return transcriptSaysStopped(p) || isOwnerStopText(inline) ? "turn stopped by the user" : "";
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
 * Does the transcript say the owner stopped the newest turn? Cursor writes "User
 * aborted request", "user_stopped_generation" or "User aborted/interrupted
 * manually."; a usage limit has the same status and is not a stop. Once a later
 * turn is at work, an older stop is not about this turn.
 */
export function transcriptSaysStopped(payload) {
  return isOwnerStopText(newestEndReason(payload));
}

/** Why the newest turn ended, as the transcript has it; "" while it is still at work. */
function newestEndReason(payload) {
  const file = transcriptOf(payload);
  const turn = file ? turnsIn(file, 200000).filter((t) => t.status !== "open" || hasWork(t)).at(-1) : null;
  return turn && turn.status !== "open" ? turn.reason : "";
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
 * How the turn ended: "ok", "aborted" (the owner or the client stopped it, so no
 * prompt follows) or "error" (nobody asked for that, so the goal goes on).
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
