/**
 * P3-K2 / D8 — positive local signal for a reverted or replaced message.
 *
 * The owner paused a generation and reverted it (msg 6) and the model still saw
 * it. Cursor sends no named "revert" event to the bridge; the Rust checkpoint
 * importer decides a branch changed when the incoming messages no longer extend
 * the current checkpoint (cursor-byok/server/src/store/checkpoints.rs
 * `import_checkpoint`). We apply the same discriminator to the body the Claude
 * transport already has, BEFORE that body replaces the pending keepalive entry:
 *
 *   user-turn prefix = ordered SHA-256 chain of the user message texts
 *
 * Only a non-extension triggers forget. A first request, an unknown session and
 * normal growth (appended tool results / user turns) never forget. No raw text
 * leaves this module; only hashes are stored. In-memory, bounded to the
 * keepalive's own `maxEntries`, no disk writes.
 */
import { createHash } from "node:crypto";
import { KEEPALIVE_DEFAULTS } from "./cache-keepalive.mjs";

const MAX_SESSIONS = Math.max(1, Math.min(32, Number(KEEPALIVE_DEFAULTS.maxEntries) || 3));

/** session id -> array of chain hashes (its length is the monotone index). */
const sessions = new Map();

function userTextOf(message) {
  if (!message || message.role !== "user") return null;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (!part || typeof part !== "object") return "";
    if (part.type === "text" || part.type === "input_text") return String(part.text || part.content || "");
    return "";
  }).join("\0");
}

/** Ordered SHA-256 chain of the user-turn texts. Never returns raw text. */
export function userPrefix(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let hash = createHash("sha256").update("revert-safety-v1\0").digest("hex");
  const chain = [];
  for (const message of messages) {
    const text = userTextOf(message);
    if (text === null) continue;
    hash = createHash("sha256").update(hash).update("\0").update(text).digest("hex");
    chain.push(hash);
  }
  return chain;
}

/**
 * True when `next` continues `previous`: every stored hash matches and there
 * are at least as many user turns as before. An equal prefix is an extension
 * (the same body retried), as is a longer one.
 */
export function prefixExtended(previous, next) {
  const before = Array.isArray(previous) ? previous : [];
  const after = Array.isArray(next) ? next : [];
  if (after.length < before.length) return false;
  return before.every((hash, i) => hash === after[i]);
}

function remember(session, prefix) {
  sessions.delete(session);
  while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  sessions.set(session, prefix);
}

/**
 * Record a real request for `session`. Returns the forget decision; the caller
 * owns the actual keepalive drop, so this module never holds entry state and
 * `forgotten` is always 0.
 */
export function noteRequest(session, body) {
  const id = String(session || "");
  if (!id) return { forget: false, forgotten: 0 };
  const prefix = userPrefix(body);
  const known = sessions.get(id);
  if (!known) {
    remember(id, prefix);
    return { forget: false, forgotten: 0 };
  }
  const extended = prefixExtended(known, prefix);
  remember(id, prefix);
  return extended ? { forget: false, forgotten: 0 } : { forget: true, forgotten: 0 };
}
