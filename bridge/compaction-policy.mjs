/**
 * §81/§82 2026-11-09 — how a chat uses its context window: when it compacts,
 * how much stays verbatim, and how much of the window the answer may take.
 *
 * Owner (§81): "20k limit is stupid, put the max limit of whatever is allowed
 * and make sure this never happens again with any provider or chat or models".
 * Owner (§82): "who told u to do half the route verbatim? i want it all
 * verbatim, i want to use my context to it's fullest".
 * Owner (§83, quality-first): the 900K trigger / 750K keep policy made the
 * model carry almost a million tokens; compact at 700K and keep 350K verbatim.
 *
 * Pi compacts a session in one step: everything older than the cut point is
 * replaced by a written summary, everything newer stays as real messages. Two
 * numbers decide it, both read by Pi ONCE at worker start from the agent dir's
 * settings.json: `reserveTokens` (Pi compacts between steps when the real
 * context exceeds window − reserve) and `keepRecentTokens` (how much stays
 * verbatim). The slot has a third: it compacts after a turn settles when the
 * provider reported more than TRIGGER (pi-slot maybeCompact).
 *
 * The physics, measured (docs/CHANGES.md §82):
 *   - A chat is verbatim until it compacts. The latest safe point to compact
 *     is set by the hard ceiling of the provider: on the Anthropic route the
 *     API refuses input + max_tokens > window, and that refusal is NOT one Pi
 *     recognises as overflow ("prompt is too long" is; "input length and
 *     max_tokens exceed context limit" is not) — a chat past it would be stuck.
 *     outputRoom() below keeps every request under that rule, so the ceiling
 *     is window − OUTPUT_FLOOR and an overshoot becomes the recognised error
 *     (Pi then compacts and retries once).
 *   - A turn can add up to ~136K tokens before the slot sees it settle (the
 *     worst turn in the owner's logs; p95 ~80K). TRIGGER leaves that headroom
 *     under the ceiling; Pi's own between-steps check (reserve = window −
 *     TRIGGER) catches a turn that keeps growing.
 *   - After a compaction the session is keep + summary; the next compaction
 *     comes TRIGGER − keep − summary tokens later. §83 quality-first: keep
 *     one third of the window verbatim (350K), not three quarters (750K), so
 *     the model's attention is not spread over almost a million tokens of
 *     stale tool output. The oldest 350K is summarised; a heavy turn still
 *     has 350K of headroom before the next compaction, so it cannot compact
 *     on every single turn.
 *
 * ONE source: the slot writes `compaction` into the agent dir of EVERY worker
 * it spawns, both routes, before Pi starts (bringSlotUp → writeCompactionPolicy),
 * reads TRIGGER_RATIO for its own compaction, and the Claude adapter applies
 * outputRoom(). PI_SLOT_KEEP_RECENT_TOKENS / PI_SLOT_COMPACT_TRIGGER are the
 * proofs' knobs (the sandbox chat is ~45K tokens).
 */
import fs from "node:fs";
import path from "node:path";

/** The slot compacts after a settled turn whose provider-reported context exceeds this share of the window. */
export const TRIGGER_RATIO = 0.7;
/** Share of the window that stays verbatim after a compaction (the oldest window × (TRIGGER − KEEP) is summarised). */
export const KEEP_RECENT_RATIO = 0.35;
/** The window assumed before a worker reports one (both routes run 1M models). */
export const DEFAULT_WINDOW_TOKENS = 1_000_000;
/**
 * The least output room a request keeps under the window (max_tokens floor):
 * above every budget-based thinking level Pi sends (16 384) with room for the
 * answer; a reply that needs more at the very top of the window ends with a
 * length stop, which Pi treats as recoverable (one compaction and retry).
 */
export const OUTPUT_FLOOR_TOKENS = 32_000;
/** Chars per token assumed for a request body until the wire has measured one. */
export const DEFAULT_CHARS_PER_TOKEN = 3.5;
/** Safety on the input estimate before the max_tokens cap is computed. */
export const INPUT_ESTIMATE_MARGIN = 1.08;

function windowOf(windowTokens) {
  const n = Number(windowTokens);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WINDOW_TOKENS;
}

function knob(env, name) {
  const n = Number(env?.[name]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The token count the slot compacts at, for a window. */
export function compactTrigger(windowTokens = DEFAULT_WINDOW_TOKENS, env = process.env) {
  const window = windowOf(windowTokens);
  return knob(env, "PI_SLOT_COMPACT_TRIGGER") ?? Math.floor(window * TRIGGER_RATIO);
}

/**
 * The compaction settings for a worker on `windowTokens`:
 *   keepRecentTokens  what stays verbatim (KEEP_RECENT_RATIO of the window)
 *   reserveTokens     window − trigger: Pi's own between-steps check fires at
 *                     the same point as the slot's after-turn check
 * Both knobs replace the ratio-derived figures when set.
 */
export function compactionPolicy(windowTokens = DEFAULT_WINDOW_TOKENS, env = process.env) {
  const window = windowOf(windowTokens);
  const trigger = compactTrigger(window, env);
  const keep = knob(env, "PI_SLOT_KEEP_RECENT_TOKENS") ?? Math.floor(window * KEEP_RECENT_RATIO);
  return {
    enabled: true,
    keepRecentTokens: Math.min(keep, Math.max(0, trigger - 1)),
    reserveTokens: Math.max(1, window - trigger),
  };
}

/**
 * Merge the policy into `<agentDir>/settings.json` (created when missing;
 * every other key is kept). Returns what changed, for the log.
 */
export function writeCompactionPolicy(agentDir, windowTokens = DEFAULT_WINDOW_TOKENS, env = process.env) {
  const file = path.join(String(agentDir), "settings.json");
  let settings = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed;
  } catch {
    // missing or unreadable: written fresh below
  }
  const before = settings.compaction && typeof settings.compaction === "object" ? settings.compaction : {};
  const policy = compactionPolicy(windowTokens, env);
  const next = { ...before, ...policy };
  const changed = Object.keys(policy).filter((key) => before[key] !== policy[key]);
  if (!changed.length) return { file, changed: [], policy };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...settings, compaction: next }, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return { file, changed, policy };
}

/** The compaction settings a settings.json holds, as Pi would resolve them (no model override). */
export function readCompactionSettings(agentDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(String(agentDir), "settings.json"), "utf8").replace(/^\uFEFF/, ""));
    const c = parsed?.compaction && typeof parsed.compaction === "object" ? parsed.compaction : {};
    return { enabled: c.enabled !== false, keepRecentTokens: Number(c.keepRecentTokens) || 20_000, reserveTokens: Number(c.reserveTokens) || 16_384 };
  } catch {
    return { enabled: true, keepRecentTokens: 20_000, reserveTokens: 16_384 };
  }
}

/**
 * §82: the max_tokens a request may carry so that input + max_tokens stays
 * under the window (the Anthropic rule). `estimatedInputTokens` is the body's
 * chars ÷ the measured chars-per-token, widened by INPUT_ESTIMATE_MARGIN.
 * Returns the requested value when there is room, a smaller one when the
 * input is near the top, never below OUTPUT_FLOOR_TOKENS (an input that
 * leaves less than the floor is sent as is: the API's "prompt is too long"
 * is the error Pi recovers from).
 */
export function outputRoom({ requestedMaxTokens, estimatedInputTokens, windowTokens = DEFAULT_WINDOW_TOKENS, floor = OUTPUT_FLOOR_TOKENS }) {
  const window = windowOf(windowTokens);
  const requested = Number(requestedMaxTokens);
  const est = Math.max(0, Number(estimatedInputTokens) || 0);
  const room = Math.floor(window - est * INPUT_ESTIMATE_MARGIN);
  const want = Number.isFinite(requested) && requested > 0 ? requested : floor;
  return Math.max(floor, Math.min(want, room));
}

/**
 * A running chars-per-token measure from (bodyChars, contextTokens) pairs the
 * wire reports, used by outputRoom's caller. Exponential average over the
 * last requests; starts at DEFAULT_CHARS_PER_TOKEN; clamped to a sane band so
 * one odd sample (an image-heavy body) cannot swing the cap.
 */
export function charsPerTokenMeter(initial = DEFAULT_CHARS_PER_TOKEN) {
  let value = initial;
  let samples = 0;
  return {
    get value() { return value; },
    get samples() { return samples; },
    note(bodyChars, contextTokens) {
      const chars = Number(bodyChars);
      const tokens = Number(contextTokens);
      if (!(chars > 1000) || !(tokens > 250)) return value;
      const sample = Math.min(6, Math.max(2, chars / tokens));
      value = samples === 0 ? sample : value * 0.7 + sample * 0.3;
      samples += 1;
      return value;
    },
    estimateTokens(bodyChars) {
      return Math.ceil(Math.max(0, Number(bodyChars) || 0) / value);
    },
  };
}
