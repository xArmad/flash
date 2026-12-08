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
export const MAX_FOLLOWUP_LOOPS = positiveLimit(process.env.FLASH_GOAL_MAX_LOOPS, 25);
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

/** Everything the turn surfaced, from whatever the hook gave us. */
export function turnTextFrom(payload) {
  if (typeof payload === "string") return payload.slice(0, 200000);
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
      if (cfg?.judge === "deepseek") {
        const args = [path.join(HERE, "goal-ask.mjs"), "--deepseek"];
        if (cfg.model) args.push("--model", String(cfg.model));
        // Sanitise here: the hook reads the file itself rather than running the
        // CLI, so an effort written by hand or by an older version ("medium")
        // reached goal-ask, which refused it, and EVERY judged turn failed with
        // "judge exited 2" until the file was fixed. Unknown means the default.
        const effort = usableEffort(cfg.effort, "deepseek");
        if (effort) args.push("--effort", effort);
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
function pruneClaims(dir) {
  let names = [];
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
    /\brate_limit_error\b|\binsufficient_quota\b|\bcredit balance is too low\b/i,
    /\b(weekly|daily|monthly|five[- ]hour|5[- ]hour)\s+(usage\s+)?limit\b/i,
    /\b(usage|rate|quota)\s+limit\s+(reached|exceeded|hit)\b/i,
    /\binsufficient\s+(credit|credits|funds|balance)\b/i,
  ].some((re) => re.test(s));
  if (!notice && !raw) return null;
  // A failure that also says the judge itself is broken is not a clean quota
  // answer; keep it a judge error. (`judge exited 2:` is the hook's own wrapper,
  // not the judge's complaint, so it is not on this list.)
  if (/\bnot a verdict\b|\bjudge failed to start\b|\bENOENT\b/i.test(s)) return null;
  const provider = /anthropic|claude/i.test(s) ? "Claude"
    : /deepseek|opencode/i.test(s) ? "DeepSeek"
      // An Anthropic-shaped error body names no product, but `rate_limit_error`
      // is Anthropic's own type string, so it is named rather than left generic.
      : /rate_limit_error|anthropic-ratelimit/i.test(s) ? "Claude"
        : "";
  const status = (/\bHTTP\s*(\d{3})/i.exec(s) || [])[1] || (/402|balance|credit/i.test(s) ? "402" : "429");
  const window = (/weekly\b/i.test(s) ? "weekly"
    : /\b(five|5)[- ]hour\b/i.test(s) ? "five-hour"
      : /monthly\b/i.test(s) ? "monthly"
        : "usage") + " limit";
  return { provider, window, status, resetAt, unfunded: /no api credit|credit balance is too low|insufficient (credit|credits|funds|balance)/i.test(s) && !resetAt };
}

export function runOnce({ conversationId, payload, judgeCmd } = {}) {
  const chat = String(conversationId ?? "");
  let current = goal.readGoal(chat);
  if (!current || current.status !== "active") return { followup_message: "" };
  // One goal per session, as in Claude Code: a goal already driven by another
  // conversation is not judged here, so a second chat cannot inherit it.
  if (!goal.mayDrive(current, chat)) return { followup_message: "" };
  // A goal belongs to a project. If this chat is opened on a different one, the
  // goal is not judged here at all - that is how a Secondman goal reached a
  // bloupsie chat.
  if (!goal.sameWorkspace(current.boundWorkspace || current.workspace, workspaceOf(payload))) {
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
  // A turn that ended by handing work to subagents, background tasks or a running
  // process is WAITING, not unfinished. Prompting it here is what produced
  // "I'll continue when the subagents come back" followed by an interrupt. Only
  // the NEWEST turn can be waiting; an older turn's "build still running" must
  // not silence the turn that just finished.
  const waiting = waitingForBackground(newestTurnText(turn));
  if (waiting) {
    goal.recordSkip(chat, `waiting: ${waiting}`);
    return { followup_message: "" };
  }
  // Cursor's own loop counter is a hard cap: past it, a follow-up would fight the
  // client instead of helping the goal.
  const loops = Number(payload?.loop_count);
  if (Number.isFinite(loops) && loops >= MAX_FOLLOWUP_LOOPS) {
    goal.recordSkip(chat, `loop_count ${loops}`);
    return { followup_message: "" };
  }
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
  if (!claimTurn(chat, generation)) {
    goal.recordSkip(chat, "same turn already answered");
    return { followup_message: "" };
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
  const patterns = [
    /\b(wait|waiting|waits)\b[^.]{0,80}\b(sub-?agents?|background|tasks?|jobs?|workers?|process(?:es)?|runs?|builds?|tests?)\b/i,
    /\b(sub-?agents?|background tasks?|background jobs?|workers?)\b[^.]{0,60}\b(are|is|still|come back|return|finish|complete|running|working|report(?:s|ed)? back|will report|notify)\b/i,
    /\b(once|when|after)\b[^.]{0,60}\b(sub-?agents?|background|tasks?|jobs?|fan-?out|workers?)\b[^.]{0,40}\b(come back|return|finish|complete|done|report|lands?|landed|notify)\b/i,
    // Something EXTERNAL is still running. "still working on the tests" is the
    // agent describing its own progress and must not count.
    /\b(still|currently)\s+(running|in progress|building|processing|compiling)\b/i,
    /\bI(?:'ll| will)\s+(continue|resume|pick (?:this )?up)\b[^.]{0,80}\b(after|when|once)\b/i,
    /\bleft (?:it )?running\b|\brunning in the background\b|\basynchronously\b/i,
    // The turn handed work to something that will report back on its own.
    /\b(they|it|those|the (?:agents?|workers?|jobs?|tasks?))\b[^.]{0,40}\b(report back|notify me|ping me|check back)\b/i,
    /\b(kick(?:ed|ing)? off|launched|started|spawned)\b[^.]{0,60}\b(fan-?out|sub-?agents?|background|parallel (?:agents?|workers?))\b/i,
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
  // A STOP is the owner's instruction and pauses the goal. An ERROR is not: the
  // turn failed on its own, so the goal only skips and stays active.
  //
  // Cursor reports a manual stop as `status: "error"` with a reason such as
  // `user_stopped_generation`, so the status alone cannot decide: the reason must
  // be read too. Treating every `error` as a stop killed goals nobody stopped;
  // treating none as a stop brought back the "I paused and it kept going" loop.
  if (state === "aborted") return `turn ${state}`;
  const record = transcriptTurnStatus(p);
  if (record === "aborted") return `transcript turn ${record}`;
  if (record === "error" && transcriptSaysStopped(p)) return "transcript turn stopped by the user";
  return "";
}

/**
 * Does the newest end-of-turn record describe a user stop in its reason, even
 * though its status says "error"? Cursor writes `user_stopped_generation`.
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
    return /(user.?stopp?ed|stopped.?by.?user|user.?cancel|interrupted.?by.?user)/.test(reason);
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
