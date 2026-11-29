/**
 * §62 2026-11-01 — Tool-result text compaction, plus a deterministic
 * per-result ceiling (§83 2026-11-12).
 *
 * Both functions are PURE and DETERMINISTIC functions of one tool result's
 * own text: the same input always yields the same output, so a result
 * compacted on turn N is compacted identically on every later turn and the
 * cached prefix never moves. Used by context-dedupe.mjs for both routes.
 *
 * Compaction only removes bytes that carry no information for the model:
 *   1. ANSI escape sequences (colors, cursor moves).
 *   2. Carriage-return progress overwrites: "a\rb\rc" on one line → "c".
 *   3. The Visual Studio Developer PowerShell banner this machine's shell
 *      prints before every command (4 lines, ~330 chars, every call).
 *   4. Trailing spaces/tabs at line ends (Format-Table pads to console width).
 *   5. Runs of >2 identical consecutive lines → first line + a
 *      "[… previous line repeated N more times]" marker.
 *   6. Runs of >2 blank lines → 2 blank lines.
 * Nothing is summarized, truncated or re-ordered; Read line numbers, code
 * and error text are untouched. JetBrains' RTK study found LOSSY tool-output
 * compression costs more (re-reads); this part is lossless by construction.
 *
 * The ceiling is deliberately separate and age-independent. It caps ONE
 * oversized result at the moment it is inserted, never rewrites an older
 * message, so it is cache-safe. Shell, search, web and MCP output get 32K
 * chars; a Read gets 200K so a normal file is never cut. A cut result says
 * how to get the missing part (read offset/limit or a narrower command), and
 * the model can always re-read. This is the direct answer to the measured
 * 3.7M-char context: one noisy command can no longer become the session.
 */

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const BANNER_RE = /^\*{20,}\r?\n\*\* Visual Studio \d+ Developer PowerShell v[^\n]*\r?\n\*\* Copyright \(c\) \d+ Microsoft Corporation\r?\n\*{20,}[ \t]*(?:\r?\n|$)/gm;

// Only shell output is compacted. Read/Grep/Glob/web output mirrors real file
// or page bytes: trimming a trailing space there would let the model write an
// Edit old_string that no longer matches the file (proof A16). Every byte of
// the measured savings came from shell output anyway.
const SHELL_TOOL_RE = /^(bash|shell|powershell|run_terminal_cmd|terminal|run_command|pwsh)$/i;
const READ_TOOL_RE = /^(read|readfile)$/i;
const TOOL_RESULT_CAP = 32_000;
const READ_RESULT_CAP = 200_000;
const CAP_MARKER = "\n\n[... result truncated; use read offset/limit or a narrower command ...]\n\n";

export function isShellTool(name) {
  return SHELL_TOOL_RE.test(String(name || ""));
}

export function isReadTool(name) {
  return READ_TOOL_RE.test(String(name || ""));
}

/**
 * Bound one result's text. Pure and idempotent: an already-capped text is
 * returned unchanged. The marker is part of the cap, so the stored message
 * never grows on a later pass.
 */
export function capToolText(text, toolName) {
  if (typeof text !== "string") return text;
  const cap = isReadTool(toolName) ? READ_RESULT_CAP : TOOL_RESULT_CAP;
  if (text.length <= cap) return text;
  const room = Math.max(1, cap - CAP_MARKER.length);
  const head = Math.floor(room * 0.75);
  const tail = room - head;
  return `${text.slice(0, head)}${CAP_MARKER}${text.slice(-tail)}`;
}

export function compactToolText(text, toolName) {
  if (!isShellTool(toolName)) return text;
  if (typeof text !== "string" || text.length < 64) return text;
  let t = text;
  if (t.includes("\x1b")) t = t.replace(ANSI_RE, "");
  if (t.includes("Developer PowerShell")) t = t.replace(BANNER_RE, "");
  if (t.includes("\r")) {
    t = t.replace(/\r\n/g, "\n");
    if (t.includes("\r")) t = t.split("\n").map((line) => (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line)).join("\n");
  }
  const lines = t.split("\n");
  const out = [];
  let blankRun = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/[ \t]+$/, "");
    if (line === "") {
      blankRun += 1;
      if (blankRun > 2) continue;
      out.push(line);
      continue;
    }
    blankRun = 0;
    let j = i + 1;
    while (j < lines.length && lines[j].replace(/[ \t]+$/, "") === line) j += 1;
    const run = j - i;
    if (run > 2) {
      out.push(line, `[… previous line repeated ${run - 1} more times]`);
      i = j - 1;
      continue;
    }
    out.push(line);
  }
  while (out.length && out[0] === "") out.shift();
  const result = out.join("\n");
  return result.length < text.length ? result : text;
}
