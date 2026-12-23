/**
 * Send each screenshot to Anthropic once, then refer to it by id.
 *
 * Why (measured 2026-11-21 on the "Sard app redesign" chat): a turn added ~300
 * tokens but uploaded 31 MB (53 MB before body-fit) because every earlier
 * screenshot was resent as base64 on every request. Context was 641k tokens,
 * about 2.6 MB of text; the rest was image bytes. Each turn took 10-18 s just to
 * upload, which triggered Cursor's "Taking longer than expected" and a cancel.
 *
 * The Files API (proven with this OAuth token, in a top-level image block and
 * inside a tool_result) lets an image be uploaded once and referenced as
 * {"type":"image","source":{"type":"file","file_id":...}}. The model sees the
 * same image; nothing is removed or summarized.
 *
 * Rules:
 *   - Only base64 images of at least MIN_OFFLOAD_BYTES are moved; small ones
 *     cost less inline than a lookup.
 *   - Images in the newest KEEP_INLINE_TAIL messages stay inline, so the turn
 *     being answered never waits on an upload.
 *   - An image is identified by the sha256 of its bytes, so the same screenshot
 *     always maps to the same file_id (stable request prefix, cache-safe).
 *   - Every failure leaves the image inline. This step can make a request
 *     smaller; it can never make one fail.
 */
import { createHash } from "node:crypto";

export const MIN_OFFLOAD_BYTES = 64 * 1024;
export const KEEP_INLINE_TAIL = 2;
export const FILE_TTL_SECONDS = 30 * 24 * 60 * 60;
// Re-upload a cached file that expires within this window, so a long-lived
// chat never references a file that disappears mid-turn.
export const REFRESH_BEFORE_MS = 24 * 60 * 60 * 1000;
export const FILES_BETA = "files-api-2025-04-14";
// Parallel uploads and a per-turn cap keep the first turn of a huge chat fast.
export const UPLOAD_CONCURRENCY = 8;
export const MAX_NEW_UPLOADS_PER_TURN = 40;
/** How long a turn waits for its uploads. A slower one finishes for the next turn. */
export const UPLOAD_BUDGET_MS = 10_000;

function base64Image(block) {
  return block?.type === "image" && block.source?.type === "base64" && typeof block.source.data === "string"
    ? block.source
    : null;
}

/** Every inline base64 image eligible for offload, with where it sits. */
export function offloadSites(messages, { minBytes = MIN_OFFLOAD_BYTES, keepTail = KEEP_INLINE_TAIL } = {}) {
  const sites = [];
  const until = Math.max(0, messages.length - keepTail);
  for (let m = 0; m < until; m += 1) {
    const content = messages[m]?.content;
    if (!Array.isArray(content)) continue;
    content.forEach((block, b) => {
      const top = base64Image(block);
      if (top && top.data.length >= minBytes) sites.push({ m, b, inner: -1, source: top });
      if (block?.type === "tool_result" && Array.isArray(block.content)) {
        block.content.forEach((part, i) => {
          const inner = base64Image(part);
          if (inner && inner.data.length >= minBytes) sites.push({ m, b, inner: i, source: inner });
        });
      }
    });
  }
  return sites;
}

export function imageKey(source) {
  return createHash("sha256").update(String(source.media_type || "")).update("\n").update(source.data).digest("hex");
}

/**
 * Replace eligible images with file references.
 *
 * @param {object} body  Anthropic Messages request body (not mutated).
 * @param {object} deps
 *   cache:   { get(key) -> {fileId, expiresAtMs} | undefined, set(key, entry) }
 *   upload:  async ({ bytes, mediaType }) -> { fileId, expiresAtMs }   (throws on failure)
 *   now:     () => ms
 *   signal:  aborts when the turn is stopped
 * @returns {Promise<{ body, changed, offloaded, uploaded, reused, failed, savedBytes }>}
 */
export async function offloadImages(body, { cache, upload, now = Date.now, minBytes, keepTail, concurrency = UPLOAD_CONCURRENCY, maxNewPerTurn = MAX_NEW_UPLOADS_PER_TURN, budgetMs = UPLOAD_BUDGET_MS, signal = null } = {}) {
  const stats = { changed: false, offloaded: 0, uploaded: 0, reused: 0, failed: 0, deferred: 0, savedBytes: 0 };
  if (!Array.isArray(body?.messages) || !cache || typeof upload !== "function") return { body, ...stats };
  const sites = offloadSites(body.messages, { minBytes, keepTail });
  if (!sites.length) return { body, ...stats };

  const resolved = new Map();
  const pending = [];
  for (const site of sites) {
    const key = imageKey(site.source);
    if (resolved.has(key) || pending.some((p) => p.key === key)) continue;
    const hit = cache.get(key);
    if (hit?.fileId && Number(hit.expiresAtMs || 0) - now() > REFRESH_BEFORE_MS) {
      resolved.set(key, hit.fileId);
      stats.reused += 1;
      continue;
    }
    pending.push({ key, site });
  }
  // Measured 2026-11-21: 59 screenshots uploaded one by one took 50 s, long
  // enough for Cursor to cancel the turn. Upload in parallel, and cap how many
  // new screenshots one turn uploads; the rest stay inline this turn (body-fit
  // still keeps the request under the limit) and move on later turns.
  const batch = pending.slice(0, maxNewPerTurn);
  let next = 0;
  async function worker() {
    while (next < batch.length && !signal?.aborted) {
      const { key, site } = batch[next];
      next += 1;
      try {
        const bytes = Buffer.from(site.source.data, "base64");
        // One quick retry: measured 4 of 40 parallel uploads failing once and
        // succeeding on the next try (2026-11-21).
        let entry;
        try {
          entry = await upload({ bytes, mediaType: site.source.media_type || "image/png" });
        } catch (error) {
          if (signal?.aborted) throw error;
          entry = await upload({ bytes, mediaType: site.source.media_type || "image/png" });
        }
        if (!entry?.fileId) throw new Error("upload returned no file id");
        cache.set(key, { fileId: entry.fileId, expiresAtMs: entry.expiresAtMs, bytes: bytes.length });
        resolved.set(key, entry.fileId);
        stats.uploaded += 1;
      } catch {
        resolved.set(key, null);
        stats.failed += 1;
      }
    }
  }
  let timer;
  await Promise.race([
    Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, worker)),
    new Promise((resolve) => { timer = setTimeout(resolve, budgetMs); }),
  ]);
  clearTimeout(timer);
  stats.deferred = pending.length - stats.uploaded - stats.failed;

  const messages = body.messages.slice();
  const touched = new Set();
  for (const site of sites) {
    const fileId = resolved.get(imageKey(site.source));
    if (!fileId) continue;
    if (!touched.has(site.m)) {
      const msg = messages[site.m];
      messages[site.m] = {
        ...msg,
        content: msg.content.map((block) =>
          block?.type === "tool_result" && Array.isArray(block.content) ? { ...block, content: block.content.slice() } : block,
        ),
      };
      touched.add(site.m);
    }
    const reference = { type: "image", source: { type: "file", file_id: fileId } };
    const holder = messages[site.m].content;
    if (site.inner < 0) {
      const old = holder[site.b];
      holder[site.b] = old.cache_control ? { ...reference, cache_control: old.cache_control } : reference;
    } else {
      const old = holder[site.b].content[site.inner];
      holder[site.b].content[site.inner] = old.cache_control ? { ...reference, cache_control: old.cache_control } : reference;
    }
    stats.offloaded += 1;
    stats.savedBytes += site.source.data.length;
  }
  if (!stats.offloaded) return { body, ...stats };
  return { body: { ...body, messages }, ...stats, changed: true };
}

/** True when a request body references any uploaded file. */
export function usesFiles(body) {
  return JSON.stringify(body?.messages || []).includes('"type":"file"');
}

/** A Messages refusal that names a missing or expired file. */
export function isFileRefusal(status, detail) {
  return (status === 400 || status === 404) && /file[_ ]?id|file not found|expired file|could not find file|files?\b.*(not found|expired|does not exist)/i.test(String(detail || ""));
}
