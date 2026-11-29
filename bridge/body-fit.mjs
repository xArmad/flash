/**
 * Keep a Claude request under the Messages API byte limit without dropping
 * the conversation (owner, 2026-11-20: "I REALLY don't want to start a new
 * chat").
 *
 * Measured: chat be02fe9d grew from 19.4M to 24.4M chars of `messages` in 30 s
 * while its token count only moved 583k -> 592k. The growth was screenshots
 * (base64 image blocks), not text. Once the body passed 32 MB the transport
 * refused it with 413 before Anthropic saw it (body-read.mjs DEFAULT_LIMIT),
 * and every retry failed identically, so the chat could never be continued.
 *
 * Anthropic's own limit is 32 MB per Messages request ("Request size limits",
 * platform.claude.com/docs/en/api/errors). The model never sees more than a
 * downscaled image anyway (vision docs: long edge 1568 px, 2576 px on 4.7+),
 * so an OLD image costs bytes, not understanding.
 *
 * Policy, cheapest loss first, newest content never touched:
 *   1. If the serialized body fits under the budget, change nothing (so the
 *      prompt cache is unaffected for every normal chat).
 *   2. Otherwise replace image blocks with a one-line text placeholder,
 *      OLDEST first, until it fits. The newest KEEP_NEWEST_IMAGES images and
 *      everything in the newest KEEP_TAIL_MESSAGES messages stay as they are.
 *   3. If still over, truncate the oldest long tool_result texts (head + tail
 *      kept), oldest first, outside the same protected tail.
 * Pure: returns a new body; the input is not mutated. The same input always
 * gives the same output, so a retried request keeps a stable prefix.
 */

export const API_BODY_LIMIT_BYTES = 32 * 1024 * 1024;
// Headroom for headers the transport adds after this step and for JSON
// escaping differences: aim well under the hard limit.
export const BODY_BUDGET_BYTES = 30 * 1024 * 1024;
export const KEEP_NEWEST_IMAGES = 6;
export const KEEP_TAIL_MESSAGES = 12;
const RESULT_KEEP_HEAD = 2_000;
const RESULT_KEEP_TAIL = 1_000;
const MIN_TRUNCATE_CHARS = 8_000;

const IMAGE_PLACEHOLDER =
  "[older image removed so the conversation fits the API's 32 MB request limit; it was already seen earlier in this chat]";

function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Every image block in message order: [{ m, path }] where path walks to it. */
function imageSites(messages) {
  const sites = [];
  messages.forEach((msg, m) => {
    if (!Array.isArray(msg?.content)) return;
    msg.content.forEach((block, b) => {
      if (block?.type === "image") sites.push({ m, b, inner: -1 });
      if (block?.type === "tool_result" && Array.isArray(block.content)) {
        block.content.forEach((part, i) => {
          if (part?.type === "image") sites.push({ m, b, inner: i });
        });
      }
    });
  });
  return sites;
}

function cloneMessage(msg) {
  return { ...msg, content: Array.isArray(msg.content) ? msg.content.map((b) => (b && typeof b === "object" ? { ...b, content: Array.isArray(b.content) ? b.content.slice() : b.content } : b)) : msg.content };
}

/**
 * @param {object} body Anthropic Messages request body (already elided/deduped).
 * @returns {{ body: object, changed: boolean, before: number, after: number, imagesRemoved: number, resultsTruncated: number, fits: boolean }}
 */
export function fitBodyToLimit(body, { budget = BODY_BUDGET_BYTES, keepNewestImages = KEEP_NEWEST_IMAGES, keepTailMessages = KEEP_TAIL_MESSAGES } = {}) {
  const before = byteLength(body);
  const stats = { changed: false, before, after: before, imagesRemoved: 0, resultsTruncated: 0, fits: before <= budget };
  if (before <= budget || !Array.isArray(body?.messages)) return { body, ...stats };

  const messages = body.messages.map(cloneMessage);
  const protectedFrom = Math.max(0, messages.length - keepTailMessages);
  let size = before;

  // 1. Oldest images first, outside the protected tail, keeping the newest N.
  const sites = imageSites(messages);
  const removable = sites.slice(0, Math.max(0, sites.length - keepNewestImages)).filter((s) => s.m < protectedFrom);
  for (const site of removable) {
    if (size <= budget) break;
    const block = messages[site.m].content[site.b];
    const target = site.inner < 0 ? block : block.content[site.inner];
    const old = byteLength(target);
    const replacement = { type: "text", text: IMAGE_PLACEHOLDER };
    if (site.inner < 0) messages[site.m].content[site.b] = replacement;
    else block.content[site.inner] = replacement;
    size -= old - byteLength(replacement);
    stats.imagesRemoved += 1;
  }

  // 2. Oldest long tool_result texts, head + tail kept.
  for (let m = 0; m < protectedFrom && size > budget; m += 1) {
    const content = messages[m].content;
    if (!Array.isArray(content)) continue;
    for (let b = 0; b < content.length && size > budget; b += 1) {
      const block = content[b];
      if (block?.type !== "tool_result") continue;
      const shrink = (text) => `${text.slice(0, RESULT_KEEP_HEAD)}\n[… ${text.length - RESULT_KEEP_HEAD - RESULT_KEEP_TAIL} chars of older tool output removed so the conversation fits the API's request limit …]\n${text.slice(-RESULT_KEEP_TAIL)}`;
      if (typeof block.content === "string" && block.content.length >= MIN_TRUNCATE_CHARS) {
        const old = byteLength(block.content);
        block.content = shrink(block.content);
        size -= old - byteLength(block.content);
        stats.resultsTruncated += 1;
      } else if (Array.isArray(block.content)) {
        block.content = block.content.map((part) => {
          if (size <= budget || part?.type !== "text" || typeof part.text !== "string" || part.text.length < MIN_TRUNCATE_CHARS) return part;
          const old = byteLength(part.text);
          const text = shrink(part.text);
          size -= old - byteLength(text);
          stats.resultsTruncated += 1;
          return { ...part, text };
        });
      }
    }
  }

  const out = { ...body, messages };
  const after = byteLength(out);
  return { body: out, ...stats, changed: true, after, fits: after <= budget };
}
