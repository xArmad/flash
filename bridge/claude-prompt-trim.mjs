/**
 * Claude website prompt trimming. Claude route only; DeepSeek never imports this.
 *
 * Why: claude.ai drops a tool_use turn, so every tool result starts a new
 * website conversation whose prompt is the whole transcript. The cost per
 * order therefore grows with every tool call. Measured on a real Opus session:
 * the Cursor wrapper (<agent_skills> 27 KB, repeated <system_reminder>, rules,
 * user_info) was resent inside every user message, and every old tool result
 * (a 46 KB file read) was resent in full on every later call.
 *
 * Rules:
 *  - The newest user message keeps its wrapper, but <agent_skills> becomes one
 *    path per line (no descriptions) and identical blocks appear once.
 *  - Older user messages keep only <user_query> (the order itself).
 *  - Tool results older than the last RECENT_MESSAGES messages keep a head and
 *    a tail. Recent results stay whole up to RECENT_RESULT_CAP.
 */

export const RECENT_MESSAGES = 6;
export const OLD_RESULT_CAP = 1800;
export const RECENT_RESULT_CAP = 14000;

const BLOCK = /<([a-z_]+)>([\s\S]*?)<\/\1>/g;

function compactSkills(inner) {
  const lines = String(inner).split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const match = line.match(/^(\s*-\s+[^:]*?\.md)(?::|$)/i) || line.match(/^(\s*-\s+[A-Za-z]:\\[^:]*?SKILL\.md)/i);
    if (match) out.push(match[1].trim());
    else if (line.trim() && !line.trim().startsWith("- ")) out.push(line.trim());
  }
  return out.join("\n");
}

/** Wrapper of the newest order: dedupe blocks, compact the skills list. */
export function trimLatestUser(text) {
  const seen = new Set();
  return String(text).replace(BLOCK, (whole, tag, inner) => {
    const key = `${tag}\u0000${inner.trim()}`;
    if (seen.has(key)) return "";
    seen.add(key);
    if (tag === "agent_skills") return `<agent_skills>\n${compactSkills(inner)}\n</agent_skills>`;
    return whole;
  }).replace(/\n{3,}/g, "\n\n").trim();
}

const WRAPPER_TAGS = new Set([
  "agent_skills",
  "system_reminder",
  "rules",
  "user_info",
  "open_and_recently_viewed_files",
  "timestamp",
  "cwd",
  "mcp_meta_tool_servers",
  "user_memory_snapshot",
  "agent_transcripts",
]);

/** Older orders: keep what the person asked, drop the repeated Cursor wrapper. */
export function trimOlderUser(text) {
  const source = String(text);
  const queries = [];
  source.replace(BLOCK, (whole, tag, inner) => {
    if (tag === "user_query") queries.push(inner.trim());
    return whole;
  });
  if (queries.length) return queries.map((q) => `<user_query>\n${q}\n</user_query>`).join("\n");
  const stripped = source.replace(BLOCK, (whole, tag) => (WRAPPER_TAGS.has(tag) ? "" : whole)).replace(/\n{3,}/g, "\n\n").trim();
  return stripped.length > OLD_RESULT_CAP ? `${stripped.slice(0, OLD_RESULT_CAP)}\n[trimmed ${stripped.length - OLD_RESULT_CAP} chars]` : stripped;
}

export function capResult(text, cap) {
  const value = String(text);
  if (value.length <= cap) return value;
  const head = Math.floor(cap * 0.7);
  const tail = cap - head;
  return `${value.slice(0, head)}\n[... ${value.length - cap} chars of this older result left out ...]\n${value.slice(value.length - tail)}`;
}

/** Index of the newest user message that is a real order (not a tool result). */
export function latestUserIndex(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (blocks.some((block) => block?.type === "tool_result")) continue;
    return i;
  }
  return -1;
}

export function promptTokenEstimate(prompt) {
  return Math.ceil(String(prompt || "").length / 3.5);
}
