/**
 * §82 - the room a Claude request leaves for its answer.
 *
 * Anthropic refuses a request whose input + max_tokens exceeds the model's
 * window; a long chat near the top of its window used to hit that refusal.
 * outputRoom() caps max_tokens so the sum stays under the window, from an
 * input estimate (body chars / a measured chars-per-token, widened by
 * INPUT_ESTIMATE_MARGIN), and never below OUTPUT_FLOOR_TOKENS: an input that
 * leaves less than the floor is sent as is, and the API's "prompt is too
 * long" reaches the engine, which compacts the chat.
 *
 * charsPerTokenMeter() is the running measure the wire feeds after each reply
 * (body chars vs the context tokens Anthropic reported).
 *
 * This module used to be compaction-policy.mjs and also wrote compaction
 * settings for the Pi agent's settings.json; Flash runs no Pi, so only the
 * output cap and the meter remain.
 */

/** The window assumed when a model's is unknown (Claude 1M). */
export const DEFAULT_WINDOW_TOKENS = 1_000_000;
/** Never cap max_tokens below this (a near-full window then gets the API's own error). */
export const OUTPUT_FLOOR_TOKENS = 32_000;
/** Chars per token assumed for a request body until the wire has measured one. */
export const DEFAULT_CHARS_PER_TOKEN = 3.5;
/** Safety on the input estimate before the max_tokens cap is computed. */
export const INPUT_ESTIMATE_MARGIN = 1.08;

function windowOf(windowTokens) {
  const n = Number(windowTokens);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_WINDOW_TOKENS;
}

/** The max_tokens a request may carry so that input + max_tokens stays under the window. */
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

/** What one image costs, in chars (~1.6K tokens). Its base64 is bytes, not tokens. */
const IMAGE_CHARS = 6_000;

/** How many of the messages' JSON chars are image bytes the model never reads as text. */
export function imageExcess(messages) {
  let excess = 0;
  const visit = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (block?.type === "tool_result") visit(block.content);
      const data = block?.type === "image" && block.source?.type === "base64" ? block.source.data : "";
      if (typeof data === "string" && data.length > IMAGE_CHARS) excess += data.length - IMAGE_CHARS;
    }
  };
  for (const message of messages || []) visit(message?.content);
  return excess;
}

/** The chars of `messages` that count toward the model's window. */
export function contextChars(messages) {
  return JSON.stringify(messages || []).length - imageExcess(messages);
}
