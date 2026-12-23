/**
 * §63 2026-11-01 — Cache-safe elision of STALE tool output in long Claude
 * conversations.
 *
 * Why: on a Claude subscription every request re-reads the whole cached
 * history, and cache reads are what drains the 5-hour bucket (the engine's own usage
 * rows: cacheRead ~75% of per-request cost; anthropics/claude-code#49302 shows
 * the subscription meters cache reads heavily). Long sessions here grow to the
 * 700k compaction point, and ~45% of that history is old tool output (web
 * pages, greps, file reads, shell logs, write/edit payloads) the model already
 * acted on many turns ago.
 *
 * Why not the server's clear_tool_uses: once the prompt passes its trigger the
 * server recomputes the cleared set on EVERY request with a sliding "keep last
 * N" window, so the prefix changes every turn and the whole history is
 * re-written at 1.25x (§60 measured this as 22.9% of a day's cost).
 *
 * This module instead moves an elision BOUNDARY in rare, large jumps:
 *   - Messages in the newest KEEP_TAIL_CHARS are never touched.
 *   - Older messages are elided only once at least JUMP_CHARS of elidable
 *     content has piled up between the boundary and that tail; then the
 *     boundary jumps to the start of the tail in one step.
 *   - The boundary is a pure function of the message prefix (walked from
 *     message 0), so every later request re-derives the SAME boundary and the
 *     SAME elided bytes. The cache is rewritten once per jump (every ~55k
 *     tokens of tool output), not once per turn. No state, survives restarts.
 *
 * What is elided before the boundary (conversation text is never touched):
 *   - tool_result text over MIN_RESULT_CHARS → head + marker + tail, so the
 *     gist (command header, final error line) stays.
 *   - tool_result images → a one-line placeholder.
 *   - tool_use string inputs over MIN_INPUT_CHARS (write content, edit
 *     old/new strings) → head + marker.
 *   - thinking / redacted_thinking blocks. Anthropic allows removing the
 *     OLDEST thinking blocks; the kept ones stay an unbroken run.
 * Exempt: memory tool results (durable scratch the model relies on).
 *
 * Every block keeps its type, ids, is_error and cache_control.
 */

// Sweep on the real 1288-request session replay (_s63_sweep.mjs), net of the
// one-time rewrite each jump costs, at cache-read weight 0.1:
//   keep 260k/jump 200k 21.8% · keep 180k/jump 200k 27.0% · keep 120k/jump
//   100k 35.8%. 140k/120k keeps ~38k tokens (15-30 tool calls) verbatim.
//
// §64b 2026-11-01: sizes now count only token-bearing content (thinking = 0,
// see messageSavings). Re-swept in TOKEN terms (_s64_sweep.mjs, 1341 real
// requests, net of jump rewrites at read weight 0.1):
//   old 140k/120k/1.5k            net 16.1%
//   100k/120k, min 0.8k, 500+250  net 20.9%   <- chosen
//   100k/80k (more jumps)         net 20.7%, 140k/200k 13.4%
// 100k token-bearing chars is about the same real tail as the old 140k
// (which was ~23% thinking chars), so recent context kept verbatim is
// unchanged; only older, already-acted-on output is trimmed further.
import { contextChars, imageExcess } from "./output-room.mjs";

export const KEEP_TAIL_CHARS = 100_000; // ~28k tokens of recent history, untouched
export const JUMP_CHARS = 120_000; // ~33k tokens of stale tool output per jump
export const MIN_RESULT_CHARS = 800;
// §156: the elision jumps above were tuned when cache READS drained the
// 5-hour subscription meter. At API prices a jump writes the whole new prefix
// (Fable 5.2: $10/MTok) to save cache reads ($0.20/MTok), so an early jump on
// a 280k-token chat cannot amortize. Only elide once the request is inside
// the last 40% of the model's window; below that, the cache is cheaper.
export const WINDOW_ELIDE_FRACTION = 0.6;
export const EST_CHARS_PER_TOKEN = 3.5;
export const MIN_INPUT_CHARS = 800;
const RESULT_HEAD = 500;
const RESULT_TAIL = 250;
const INPUT_HEAD = 400;
const IMAGE_CHARS = 6_000; // ~1.6k tokens per image, for jump accounting only
const EXEMPT_TOOL_RE = /^(memory|cc_memory)$/i;

function marker(n) {
  return `\n[… ${n} chars of older tool output omitted to save context. Re-run the tool if you need it again …]\n`;
}

/**
 * §156: decide whether a stale-elide jump is even in the money.
 *
 * A jump re-writes the whole new prefix. On Fable 5.2 that is $10/MTok; the
 * cache read it avoids is $0.20/MTok. The old jump at 280k tokens saved 71k
 * read tokens per later turn ($0.014) and cost 170,970 write tokens ($1.71),
 * a ~120-turn break-even. Keep the jump for genuine window pressure, not for
 * a chat that is only a third of the way through a 1M window.
 *
 * Returns the estimate and floor so the wire row can explain a skip.
 */
export function shouldElideForWindow({
  messages,
  contextWindow = 1_000_000,
  extraChars = 0,
  fraction = WINDOW_ELIDE_FRACTION,
} = {}) {
  const window = Number(contextWindow) || 1_000_000;
  const floor = Math.floor(window * fraction);
  let chars = Number(extraChars) || 0;
  try {
    chars += contextChars(messages);
  } catch {
    return { should: true, estimate: Infinity, floor, window, fraction };
  }
  const estimate = Math.ceil(chars / EST_CHARS_PER_TOKEN);
  return { should: estimate >= floor, estimate, floor, window, fraction };
}

// §64b: every size and threshold is overridable (sweep + proof); defaults
// are the live policy.
function params(opts = {}) {
  return {
    minResult: opts.minResultChars ?? MIN_RESULT_CHARS,
    head: opts.resultHead ?? RESULT_HEAD,
    tail: opts.resultTail ?? RESULT_TAIL,
    minInput: opts.minInputChars ?? MIN_INPUT_CHARS,
    inputHead: opts.inputHead ?? INPUT_HEAD,
  };
}

function elideText(text, p) {
  if (typeof text !== "string" || text.length < p.minResult) return text;
  const cut = text.length - p.head - p.tail;
  return text.slice(0, p.head) + marker(cut) + text.slice(-p.tail);
}

function textSavings(text, p) {
  return typeof text === "string" && text.length >= p.minResult ? text.length - p.head - p.tail - 120 : 0;
}

function resultSavings(block, p) {
  const c = block.content;
  if (typeof c === "string") return textSavings(c, p);
  if (!Array.isArray(c)) return 0;
  let n = 0;
  for (const part of c) {
    if (part?.type === "text") n += textSavings(part.text, p);
    else if (part?.type === "image") n += IMAGE_CHARS;
  }
  return n;
}

function inputSavings(input, p) {
  if (!input || typeof input !== "object") return 0;
  let n = 0;
  for (const v of Object.values(input)) {
    if (typeof v === "string" && v.length >= p.minInput) n += v.length - p.inputHead - 100;
  }
  return n;
}

function thinkingSavings(block) {
  return String(block.thinking || "").length + String(block.signature || block.data || "").length;
}

/**
 * Elidable chars inside one message (what a jump would remove), counting
 * only content that costs INPUT TOKENS.
 *
 * §64b 2026-11-01: thinking is no longer counted. count_tokens on the live
 * history (_s64_count_tokens.mjs) shows previous-turn thinking blocks cost
 * ~0 input tokens (205,881 with vs 205,888 without), yet they were ~23% of
 * the chars this walk measured. Counting them fired jumps (each a full cache
 * rewrite) for savings that did not exist, and made the "140k-char" tail
 * hold far fewer real tokens than intended.
 */
function messageSavings(msg, toolNames, p) {
  if (!Array.isArray(msg?.content)) return 0;
  let n = 0;
  for (const b of msg.content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "tool_result") {
      if (!EXEMPT_TOOL_RE.test(toolNames.get(b.tool_use_id) || "")) n += resultSavings(b, p);
    } else if (b.type === "tool_use") n += inputSavings(b.input, p);
  }
  return n;
}

// cache_control markers move every turn ([N-3], [N-1]); sizing must ignore
// them or the same message would weigh differently on consecutive requests
// and the boundary could wobble. §64b: thinking blocks are sized as 0 (they
// cost ~0 input tokens, see messageSavings).
const sizeReplacer = (key, value) => {
  if (key === "cache_control") return undefined;
  if (value && typeof value === "object" && (value.type === "thinking" || value.type === "redacted_thinking")) return undefined;
  return value;
};
function messageChars(msg) {
  try { return (JSON.stringify(msg, sizeReplacer)?.length || 0) - imageExcess([msg]); } catch { return 0; }
}
export { messageChars as tokenBearingChars };

/**
 * Pure boundary walk. Returns the number of leading messages to elide.
 * Exported for the proof.
 */
export function elisionBoundary(messages, opts = {}) {
  const keep = opts.keepTailChars ?? KEEP_TAIL_CHARS;
  const jump = opts.jumpChars ?? JUMP_CHARS;
  const p = params(opts);
  const n = messages.length;
  const size = new Array(n);
  const save = new Array(n);
  const toolNames = new Map();
  for (let i = 0; i < n; i += 1) {
    const m = messages[i];
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === "tool_use" && b.id) toolNames.set(b.id, String(b.name || ""));
    }
    size[i] = messageChars(m);
    save[i] = messageSavings(m, toolNames, p);
  }
  let b = 0;
  let c = 0; // first message of the protected tail for the current end
  let tailChars = 0;
  let pending = 0; // elidable chars in [b, c)
  for (let i = 0; i < n; i += 1) {
    tailChars += size[i];
    while (c < i && tailChars - size[c] >= keep) {
      tailChars -= size[c];
      if (c >= b) pending += save[c];
      c += 1;
    }
    if (pending >= jump && c > b) {
      b = c;
      pending = 0;
    }
  }
  // Never cut between a tool_use and its result. The boundary may fall inside a
  // task: moving it back to the last request meant one long task (900 calls
  // after a single message) was never trimmed at all.
  while (b > 0 && startsWithResult(messages[b])) b -= 1;
  return b;
}

const startsWithResult = (message) => message?.role === "user" && message.content?.[0]?.type === "tool_result";

function elideBlock(block, toolNames, stats, p) {
  if (!block || typeof block !== "object") return block;
  if (block.type === "tool_result") {
    if (EXEMPT_TOOL_RE.test(toolNames.get(block.tool_use_id) || "")) return block;
    if (typeof block.content === "string") {
      const t = elideText(block.content, p);
      if (t === block.content) return block;
      stats.saved += block.content.length - t.length;
      stats.results += 1;
      return { ...block, content: t };
    }
    if (!Array.isArray(block.content)) return block;
    let changed = false;
    const content = block.content.map((part) => {
      if (part?.type === "text") {
        const t = elideText(part.text, p);
        if (t === part.text) return part;
        changed = true;
        stats.saved += part.text.length - t.length;
        return { ...part, text: t };
      }
      if (part?.type === "image") {
        changed = true;
        stats.images += 1;
        stats.saved += IMAGE_CHARS;
        return { type: "text", text: "[older screenshot/image omitted to save context]" };
      }
      return part;
    });
    if (!changed) return block;
    stats.results += 1;
    return { ...block, content };
  }
  if (block.type === "tool_use" && block.input && typeof block.input === "object") {
    let changed = false;
    const input = {};
    for (const [k, v] of Object.entries(block.input)) {
      if (typeof v === "string" && v.length >= p.minInput) {
        changed = true;
        stats.saved += v.length - p.inputHead;
        input[k] = `${v.slice(0, p.inputHead)}\n[… ${v.length - p.inputHead} more chars omitted from older history …]`;
      } else input[k] = v;
    }
    if (!changed) return block;
    stats.inputs += 1;
    return { ...block, input };
  }
  return block;
}

/**
 * Returns { messages, boundary, saved, results, inputs, images, thinking }.
 * `messages` is a new array; the input is not mutated.
 */
export function elideStale(messages, opts = {}) {
  const stats = { saved: 0, results: 0, inputs: 0, images: 0, thinking: 0 };
  if (!Array.isArray(messages) || messages.length < 4) return { messages, boundary: 0, ...stats };
  const boundary = elisionBoundary(messages, opts);
  if (boundary <= 0) return { messages, boundary: 0, ...stats };
  const p = params(opts);
  const toolNames = new Map();
  for (const m of messages) {
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === "tool_use" && b.id) toolNames.set(b.id, String(b.name || ""));
    }
  }
  // The API wants the thinking of the task it is still working on, so thinking
  // is dropped only up to the last request before the boundary.
  let task = boundary;
  while (task > 0 && (messages[task]?.role !== "user" || startsWithResult(messages[task]))) task -= 1;
  const out = messages.slice();
  for (let i = 0; i < boundary; i += 1) {
    const m = out[i];
    if (!Array.isArray(m?.content)) continue;
    let content = [];
    for (const blk of m.content) {
      if (i < task && m.role === "assistant" && (blk?.type === "thinking" || blk?.type === "redacted_thinking")) {
        stats.thinking += 1;
        stats.saved += thinkingSavings(blk);
        continue;
      }
      content.push(elideBlock(blk, toolNames, stats, p));
    }
    if (!content.length) content = [{ type: "text", text: "(earlier reasoning omitted)" }];
    out[i] = { ...m, content };
  }
  return { messages: out, boundary, ...stats };
}
