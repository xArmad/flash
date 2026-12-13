/**
 * §28 proof — B2 server-side `web_fetch_20250910` fallback (mirror of B1).
 *
 * Exercises `apiRequestBody` live against two bodies:
 *   case A: the engine already supplies a `web_fetch` tool → server variant NOT appended.
 *   case B: the engine omits `web_fetch` → server variant IS appended with name=web_fetch, max_uses=5.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");

let pass = 0;
let fail = 0;
function check(label, cond) {
  cond ? pass++ : fail++;
  process.stdout.write(`${cond ? "pass" : "FAIL"}  ${label}\n`);
}

check("web_fetch_20250910 appears in apiRequestBody", /type:\s*"web_fetch_20250910"/.test(src));
check(
  "only appended when body.tools has no web_fetch entry",
  /hasWebFetch\s*=\s*clientHas\("webfetch"\)/.test(src) && /if \(!hasWebFetch\)/.test(src),
);

const mod = await import("./claude-desktop.mjs");

// Case A: the engine supplies web_fetch
const bodyA = mod.apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  tools: [{ name: "web_fetch", description: "Cursor web fetch", input_schema: { type: "object" } }],
});
check(
  "case A: the caller's web_fetch is kept, no server variant appended",
  bodyA.tools.filter((t) => t.name === "web_fetch").length === 1
    && !bodyA.tools.some((t) => t.type === "web_fetch_20250910"),
);

// Case B: no web_fetch in body
const bodyB = mod.apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
});
const serverFetch = bodyB.tools.find((t) => t && t.type === "web_fetch_20250910");
check("case B: server-side web_fetch is appended", Boolean(serverFetch));
check(
  "case B: server-side web_fetch uses name=web_fetch and max_uses=5",
  serverFetch && serverFetch.name === "web_fetch" && serverFetch.max_uses === 5,
);
check(
  "case B: both B1 (web_search) and B2 (web_fetch) land together",
  bodyB.tools.some((t) => t && t.type === "web_search_20250305")
    && bodyB.tools.some((t) => t && t.type === "web_fetch_20250910"),
);
check(
  "A20 exclude_tools lists web_fetch (so results survive context editing)",
  bodyB.context_management.edits[0].exclude_tools.includes("web_fetch"),
);

process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
