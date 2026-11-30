/**
 * §27 proof — A20 context_management body config.
 *
 * Static shape proof: parses the module source and asserts the body stanza
 * ships with the right trigger, keep, clear_at_least, and exclude_tools
 * fields, that it does not clobber a caller-supplied value, and that the beta
 * header enabling it (`context-management-2025-06-27`) is still in the
 * CLAUDE_CODE_BETAS list. The live-wire exercise is: send a request with
 * `input_tokens >= 150_000` and verify the response's `context_management`
 * field reports the edit fired. That lives in the owner's own run; this
 * proof keeps the regression surface tight.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");

let pass = 0;
let fail = 0;
function check(label, cond) {
  if (cond) {
    pass += 1;
    process.stdout.write(`pass  ${label}\n`);
  } else {
    fail += 1;
    process.stdout.write(`FAIL  ${label}\n`);
  }
}

check(
  "context-management-2025-06-27 beta is still on",
  /"context-management-2025-06-27"/.test(src),
);

check(
  "apiRequestBody adds context_management edits array",
  /body\.context_management\s*=\s*\{\s*edits:\s*\[/.test(src),
);

check(
  "clear_tool_uses_20250919 is the edit type",
  /type:\s*"clear_tool_uses_20250919"/.test(src),
);

// §60 2026-11-01: retuned from 150k/10k to an overflow guard (800k/200k);
// the 150k/10k clears forced full-history cache rewrites. See CHANGES.md §60.
check(
  "input_tokens trigger set to 800_000 (§60 overflow guard)",
  /trigger:\s*\{\s*type:\s*"input_tokens",\s*value:\s*smallWindow \? 160_000 : 800_?000\s*\}/.test(src),
);

check(
  "keep tool_uses=10",
  /keep:\s*\{\s*type:\s*"tool_uses",\s*value:\s*10\s*\}/.test(src),
);

check(
  "clear_at_least input_tokens=200_000 (§60: a clear must pay for its rewrite)",
  /clear_at_least:\s*\{\s*type:\s*"input_tokens",\s*value:\s*smallWindow \? 60_000 : 200_?000\s*\}/.test(src),
);

check(
  "exclude_tools preserves cc_memory, memory, Read, cc_skill, web_search, web_fetch",
  /exclude_tools:\s*\[\s*"cc_memory"\s*,\s*"memory"\s*,\s*"Read"\s*,\s*"cc_skill"\s*,\s*"web_search"\s*,\s*"web_fetch"\s*\]/.test(src),
);

check(
  "caller-supplied context_management wins (no clobber)",
  /if \(!body\.context_management \|\| typeof body\.context_management !== "object"\)/.test(src),
);

// Light smoke: dynamic-import apiRequestBody by extracting the function
// alone? Too much glue. Keep it to shape proof plus a reasonableness check
// that the stanza sits inside apiRequestBody and before the final `return body`.
const bodyIdx = src.indexOf("function apiRequestBody");
const stanzaIdx = src.indexOf("context_management = {", bodyIdx);
const returnIdx = src.indexOf("return body;", stanzaIdx);
check(
  "context_management stanza is inside apiRequestBody before `return body`",
  bodyIdx > 0 && stanzaIdx > bodyIdx && returnIdx > stanzaIdx,
);

process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
