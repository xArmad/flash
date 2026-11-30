/**
 * §62 2026-11-01 — Deduplicate Cursor's repeated per-turn context blocks
 * (plus lossless tool-result compaction) on the Claude Messages API path.
 *
 * Owner, 02:26 local: "There's REAL mods like headroom smth, look into them
 * and MORE. REALLY OPTIMIZE CLAUDE."
 *
 * Measured on this conversation's live the engine history (_ctx_breakdown.mjs,
 * _ctx_user_blocks.mjs): 47% of all context chars were user text, and 77% of
 * that was IDENTICAL boilerplate Cursor re-sends on every user turn —
 * <agent_skills> (23.9k chars), <mcp_meta_tool_servers> (11.5k),
 * <conversation_summary> (3.3k), <rules> (1.5k), <user_info>, ... — 246k
 * chars = 36% of the whole context, ~11k tokens added per user turn, written
 * at 1.25x and then re-read on every later request until compaction.
 *
 * Headroom's rule for cache-safe compression is "only touch bytes in a way
 * that never changes the frozen prefix". The equivalent here is a transform
 * that depends ONLY on the message itself and the messages BEFORE it:
 *   - the FIRST occurrence of a tagged block is kept verbatim;
 *   - a LATER occurrence that is byte-identical to an earlier one is replaced
 *     by a short pointer that keeps the tag name (so the model still knows
 *     the block is in force and unchanged);
 *   - a block whose content changed is kept verbatim (it is new information).
 * Appending messages never changes how an earlier message is rendered, so the
 * cached prefix stays byte-identical from turn to turn. (Only removing an
 * earlier message — compaction, §61b refusal strip — can re-render a later
 * one, and both of those already rewrite the cache from that point.)
 *
 * Tool results additionally go through compactToolText (lossless: ANSI, CR
 * progress, the VS Developer PowerShell banner, trailing whitespace, repeated
 * lines) and then capToolText (a deterministic 32K ceiling; Read gets 200K).
 * The cap is per result and never depends on age, so it is cache-safe. Tool-
 * result DEDUPE is not done: a re-read file can legitimately be identical,
 * and a pointer there would be noise for little gain (measured 0%).
 */
import { capToolText, compactToolText } from "./tool-result-compact.mjs";

// Top-level tagged blocks Cursor injects into user turns. Only blocks at
// least MIN_BLOCK chars long are worth a pointer.
const TAG_RE = /<([a-z][a-z0-9_]*)(\s[^>]*)?>[\s\S]*?<\/\1>/g;
const MIN_BLOCK = 300;
// Never pointer-ize the actual request text or volatile one-liners.
const KEEP_TAGS = new Set(["user_query", "timestamp", "system_notification", "attached_files", "manually_attached_skills"]);

const pointer = (tag) => `<${tag} unchanged="true">Identical to the <${tag}> block in an earlier user message above; it is still in effect.</${tag}>`;

function dedupeText(text, seen, stats) {
  if (typeof text !== "string" || text.length < MIN_BLOCK) return text;
  TAG_RE.lastIndex = 0;
  if (!TAG_RE.test(text)) return text;
  TAG_RE.lastIndex = 0;
  return text.replace(TAG_RE, (whole, tag) => {
    if (whole.length < MIN_BLOCK || KEEP_TAGS.has(tag)) return whole;
    if (whole.includes(' unchanged="true"')) return whole;
    if (seen.has(whole)) {
      const p = pointer(tag);
      stats.saved += whole.length - p.length;
      stats.blocks += 1;
      stats.byTag[tag] = (stats.byTag[tag] || 0) + (whole.length - p.length);
      return p;
    }
    seen.add(whole);
    return whole;
  });
}

/**
 * Returns { messages, saved, blocks, byTag, toolSaved, toolBlocks }.
 * Never mutates the input; untouched messages/blocks keep their identity.
 * Other block fields (cache_control, citations, ...) are preserved.
 *
 * §74 2026-11-07: accepts BOTH message shapes, so one function serves both
 * routes through bridge/context-pipeline.mjs:
 *   - Anthropic shape: tool output is a `tool_result` block inside a user
 *     message; the tool name comes from the assistant `tool_use` block.
 *   - the engine shape (what the engine's `context` hook sees for every provider): tool output
 *     is its own `{ role: "toolResult", toolName, content: [...] }` message.
 */
export function dedupeContext(messages) {
  const stats = { saved: 0, blocks: 0, byTag: {}, toolSaved: 0, toolBlocks: 0, toolCapped: 0, toolCapSaved: 0 };
  if (!Array.isArray(messages)) return { messages, ...stats };
  const seen = new Set();
  // tool_use_id -> tool name, from assistant tool_use blocks (shell output is
  // the only tool output that gets compacted; see tool-result-compact.mjs).
  const toolNames = new Map();
  for (const message of messages) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block && (block.type === "tool_use" || block.type === "toolCall") && block.id) toolNames.set(block.id, block.name);
    }
  }
  const out = messages.map((message) => {
    if (message?.role === "toolResult" && Array.isArray(message.content)) {
      let changed = false;
      const content = message.content.map((part) => {
        if (!part || part.type !== "text" || typeof part.text !== "string") return part;
        const compacted = compactToolText(part.text, message.toolName);
        const next = capToolText(compacted, message.toolName);
        if (next === part.text) return part;
        stats.toolSaved += part.text.length - compacted.length;
        stats.toolCapSaved += compacted.length - next.length;
        if (compacted !== part.text) stats.toolBlocks += 1;
        if (next !== compacted) stats.toolCapped += 1;
        changed = true;
        return { ...part, text: next };
      });
      return changed ? { ...message, content } : message;
    }
    if (!message || message.role !== "user") return message;
    if (typeof message.content === "string") {
      const next = dedupeText(message.content, seen, stats);
      return next === message.content ? message : { ...message, content: next };
    }
    if (!Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((block) => {
      if (!block || typeof block !== "object") return block;
      if (block.type === "text" && typeof block.text === "string") {
        const next = dedupeText(block.text, seen, stats);
        if (next === block.text) return block;
        changed = true;
        return { ...block, text: next };
      }
      if (block.type === "tool_result") {
        const toolName = toolNames.get(block.tool_use_id);
        const compactOne = (s) => {
          const compacted = compactToolText(s, toolName);
          const next = capToolText(compacted, toolName);
          if (compacted !== s) { stats.toolSaved += s.length - compacted.length; stats.toolBlocks += 1; }
          if (next !== compacted) { stats.toolCapSaved += compacted.length - next.length; stats.toolCapped += 1; }
          return next;
        };
        if (typeof block.content === "string") {
          const next = compactOne(block.content);
          if (next === block.content) return block;
          changed = true;
          return { ...block, content: next };
        }
        if (Array.isArray(block.content)) {
          let innerChanged = false;
          const inner = block.content.map((part) => {
            if (!part || part.type !== "text" || typeof part.text !== "string") return part;
            const next = compactOne(part.text);
            if (next === part.text) return part;
            innerChanged = true;
            return { ...part, text: next };
          });
          if (!innerChanged) return block;
          changed = true;
          return { ...block, content: inner };
        }
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  });
  return { messages: out, ...stats };
}
