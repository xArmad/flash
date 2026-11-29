/**
 * §160 2026-11-15 — keep Cursor's deferred ReadLints enablement from
 * invalidating the prompt-cache prefix mid-chat.
 *
 * Measured in the byok store (llm_calls + llm_call_requests, conversation
 * 349d3d07, 2026-11-14T23:52:49Z): Cursor inserted `ReadLints` after
 * `TodoWrite` and grew the system prompt by 243 chars (`<linter_errors>`),
 * after the first substantive edit. The whole tools+system prefix changed
 * under the 1h cache marker, so the next request wrote 212,703 tokens
 * instead of reading them. A later mode change removed the tool again and
 * wrote another 196,548. Those two events were 409,251 of the 1.83M cold-write
 * tokens in the last week.
 *
 * The fix is to make the deferred state permanent from the first request:
 * every Cursor body gets the canonical `ReadLints` tool directly after
 * `TodoWrite` and the canonical `<linter_errors>` block at Cursor's own
 * insertion point (after `</making_code_changes>`, before `<citing_code>`).
 * When Cursor later adds or removes them, the shaped body is already
 * byte-identical, so the cache hits.
 *
 * This is a Cursor-only normalizer. It is anchored on `TodoWrite` and the
 * `</making_code_changes>` / `<citing_code>` pair, both of which are Cursor's
 * own prompt shape; a body without those anchors is left untouched. The
 * canonical schema is frozen on purpose: using Cursor's later copy would
 * reintroduce the byte change. The tool is Cursor's native ReadLints tool;
 * Cursor's executor already handles a `tool_use` by name.
 */

/** The exact ReadLints tool Cursor added at 2026-11-14T23:52:49Z. */
export const READLINTS_TOOL = Object.freeze({
  description:
    "Read and display linter errors from the current workspace. You can provide paths to specific files or directories, or omit the argument to get diagnostics for all files.\n\n- If a file path is provided, returns diagnostics for that file only\n- If a directory path is provided, returns diagnostics for all files within that directory\n- If no path is provided, returns diagnostics for all files in the workspace\n- This tool can return linter errors that were already present before your edits, so avoid calling it with a very wide scope of files\n- NEVER call this tool on a file unless you've edited it or are about to edit it",
  input_schema: {
    properties: {
      paths: {
        description:
          "Optional. An array of paths to files or directories to read linter errors for. You can use either relative paths in the workspace or absolute paths. If provided, returns diagnostics for the specified files/directories only. If not provided, returns diagnostics for all files in the workspace.",
        items: { type: "string" },
        type: "array",
      },
    },
    type: "object",
  },
  name: "ReadLints",
});

/** The exact `<linter_errors>` block Cursor inserted with the tool. */
export const LINTER_BLOCK =
  "<linter_errors>\nAfter substantive edits, use the ReadLints tool to check recently edited files for linter errors. If you've introduced any, fix them if you can easily figure out how. Only fix pre-existing lints if necessary.\n</linter_errors>";

const LINTER_RE = /<linter_errors>[\s\S]*?<\/linter_errors>/;
const ANCHOR_RE = /<\/making_code_changes>(\s*\n\s*\n)/;
const TODO_NAME = "TodoWrite";
const READLINTS_NAME = "ReadLints";

function toolName(tool) {
  return tool && typeof tool === "object" ? String(tool.name || "") : "";
}

/**
 * Normalize Cursor's deferred ReadLints state in place.
 *
 * - tools: exactly one canonical ReadLints, directly after TodoWrite. If
 *   TodoWrite is absent, the tool list is left alone (no stable anchor).
 * - system: exactly one canonical `<linter_errors>` block at Cursor's
 *   insertion point, but only in the main system block that carries both
 *   `<making_code_changes>` and `<citing_code>` (so an always-apply skill
 *   cannot accidentally receive a copy).
 *
 * Returns the same body for convenient chaining. Idempotent.
 */
export function stabilizePrefix(body) {
  if (!body || typeof body !== "object") return body;

  if (Array.isArray(body.tools)) {
    const hasTodo = body.tools.some((tool) => toolName(tool) === TODO_NAME);
    if (hasTodo) {
      const found = body.tools.filter((tool) => toolName(tool) === READLINTS_NAME);
      // Preserve a schema Cursor already sent (newer prompts include ReadLints
      // from turn one); inject the canonical 23:52 schema only when it is
      // missing. A preserved tool loses only its cache marker: Pass 1/2 put
      // the 1h marker on the final last user-defined tool, and a marker on a
      // moved tool could push the request past the four-breakpoint cap.
      const keep = found.length
        ? (() => { const { cache_control: _marker, ...rest } = found[0]; return rest; })()
        : JSON.parse(JSON.stringify(READLINTS_TOOL));
      const without = body.tools.filter((tool) => toolName(tool) !== READLINTS_NAME);
      const todo = without.findIndex((tool) => toolName(tool) === TODO_NAME);
      without.splice(todo + 1, 0, keep);
      body.tools = without;
    }
  }

  // The instruction is only useful (and only truthful) when the tool is in
  // the request. A mode without TodoWrite keeps neither.
  const hasReadLints = Array.isArray(body.tools) && body.tools.some((tool) => toolName(tool) === READLINTS_NAME);
  if (hasReadLints && Array.isArray(body.system)) {
    body.system = body.system.map((block) => {
      if (!block || typeof block !== "object" || typeof block.text !== "string") return block;
      const text = block.text;
      // Only Cursor's main prompt has this pair. The always-apply skill and
      // Claude Code skills blocks are separate blocks and stay untouched.
      if (!text.includes("<making_code_changes>") || !text.includes("<citing_code>")) return block;
      // Keep Cursor's own block when it is already there; inject the exact
      // 23:52 block only on the old prompt that enables it late.
      if (LINTER_RE.test(text)) return block;
      const match = ANCHOR_RE.exec(text);
      if (!match) return block;
      const at = match.index + match[0].length;
      return { ...block, text: `${text.slice(0, at)}${LINTER_BLOCK}\n\n${text.slice(at)}` };
    });
  }

  return body;
}
