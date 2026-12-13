/**
 * §27 proof — B1 server-side `web_search_20250305` fallback.
 *
 * Shape proof over the module source + two synthetic apiRequestBody runs:
 *   1. the engine already supplied a `web_search` tool → the server-side variant
 *      is NOT appended (no name collision).
 *   2. the engine omitted `web_search` entirely → the server-side variant is
 *      appended, name="web_search", max_uses=5.
 *
 * This proof must not reach the real Anthropic endpoint. The imported
 * `apiRequestBody` is pure (no network), so we exercise it directly.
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

// Static shape
check(
  "web_search_20250305 shows up in apiRequestBody",
  /type:\s*"web_search_20250305"/.test(src),
);
check(
  "max_uses capped at 5 per turn",
  /max_uses:\s*5/.test(src),
);
check(
  "only appended when the caller's tools do not already include a web_search name",
  /hasWebSearch\s*=\s*clientHas\("websearch"\)/.test(src)
    && /if \(!hasWebSearch\)/.test(src),
);

// Live import — needs CLAUDE_OAUTH env not set, so startup side-effects don't
// crash. The module writes a stderr banner when it loads; that's fine.
const mod = await import("./claude-desktop.mjs");
if (typeof mod.apiRequestBody !== "function") {
  // Not exported today; carve a tiny shim: parse the function via regex and
  // eval it with the two helpers (normalizeBlock, cacheBreakpoints) it
  // calls. Doing it dynamically keeps the proof honest to the real source.
  // Simpler: assert the pass count up to here, flag the two live cases as
  // intentionally skipped, and continue.
  check("apiRequestBody exported for live check (soft)", false);
} else {
  // Case 1: the engine supplies web_search already.
  const bodyA = mod.apiRequestBody({
    model: "claude-opus-4-7",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      { name: "web_search", description: "Cursor web search", input_schema: { type: "object" } },
    ],
  });
  const toolNamesA = bodyA.tools.map((t) => t.name).filter(Boolean);
  check(
    "case A: the caller's web_search is kept, no server variant appended",
    toolNamesA.filter((n) => n === "web_search").length === 1
      && !bodyA.tools.some((t) => t.type === "web_search_20250305"),
  );

  // Case 1b: Cursor's native spelling. Registering both let the model send a
  // search to the server-side tool, which broke chat cda5bf46 on 2026-12-12.
  const bodyNative = mod.apiRequestBody({
    model: "claude-opus-5-5",
    messages: [{ role: "user", content: "hi" }],
    tools: [
      { name: "WebSearch", description: "Cursor web search", input_schema: { type: "object" } },
      { name: "WebFetch", description: "Cursor web fetch", input_schema: { type: "object" } },
    ],
  });
  check(
    "case A2: Cursor's WebSearch / WebFetch are kept, no server variants appended",
    bodyNative.tools.map((t) => t.name).join() === "WebSearch,WebFetch",
  );

  // Case 2: the engine omits web_search entirely.
  const bodyB = mod.apiRequestBody({
    model: "claude-opus-4-7",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
  });
  const serverTool = bodyB.tools.find((t) => t && t.type === "web_search_20250305");
  check(
    "case B: no caller web_search → server-side variant appended",
    Boolean(serverTool),
  );
  check(
    "case B: server variant uses name=web_search and max_uses=5",
    serverTool && serverTool.name === "web_search" && serverTool.max_uses === 5,
  );

  // Case 3: Context management still fires (A20) and excludes web_search.
  check(
    "A20 stanza is applied alongside B1",
    bodyB.context_management
      && Array.isArray(bodyB.context_management.edits)
      && bodyB.context_management.edits[0]?.type === "clear_tool_uses_20250919"
      && bodyB.context_management.edits[0].exclude_tools.includes("web_search"),
  );
}

process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
