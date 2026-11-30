/**
 * §30 + §31 proof — tool-set ordering + safe cache_control placement.
 *
 * §30 moved the three tool-set mutations above the cache-breakpoint pass.
 * §31 then tightened Pass 2 to place the stable 1h marker on the LAST
 * user-defined tool (one carrying `input_schema`), not on the final tool
 * in the array — because server-side tool entries (`web_search_20250305`,
 * `web_fetch_20250910`, `memory_20250818`) don't carry `input_schema` and
 * aren't a sanctioned carrier of cache_control.
 *
 * This proof confirms:
 *   1. The stable 1h cache_control marker lands on the last USER-DEFINED
 *      tool (not on a server-side one) across every realistic input shape.
 *   2. The server-side tools stay just outside the cached prefix — small
 *      and static, so lookback can still hit them.
 *   3. The memory swap preserves user tools when memory wasn't the only
 *      user tool.
 *   4. Total `cache_control` markers never exceed 4 (Anthropic's limit).
 */
import { apiRequestBody } from "./claude-desktop.mjs";

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  cond ? pass++ : fail++;
  process.stdout.write(`${cond ? "pass" : "FAIL"}  ${label}${extra ? ` — ${JSON.stringify(extra).slice(0, 200)}` : ""}\n`);
}

// Case 1: a request with ONLY a Read tool (no web_search, no web_fetch, no memory).
// After apiRequestBody runs:
//   - web_search_20250305 is appended.
//   - web_fetch_20250910 is appended last.
//   - §31: the stable 1h marker is placed on the LAST USER-DEFINED tool
//     (the Read tool at index 0), NOT on the final server-side web_fetch.
const body1 = apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  tools: [{ name: "Read", description: "r", input_schema: { type: "object" } }],
});
const last1 = body1.tools[body1.tools.length - 1];
check(
  "case 1: last tool is still web_fetch_20250910 (B2 appended last)",
  last1 && last1.type === "web_fetch_20250910",
  last1,
);
check(
  "case 1: last tool (server-side web_fetch) does NOT carry cache_control (safe placement)",
  last1 && !last1.cache_control,
);
check(
  "case 1: the stable 1h marker landed on the Read user-defined tool",
  body1.tools[0] && body1.tools[0].name === "Read"
    && body1.tools[0].cache_control && body1.tools[0].cache_control.ttl === "1h"
    && body1.tools[0].cache_control.type === "ephemeral",
);

// Case 2: the engine sent cc_memory + Read. After apiRequestBody:
//   - cc_memory is swapped for the server marker {type: memory_20250818}.
//   - web_search + web_fetch appended after.
//   - §31: stable marker lands on the last USER-DEFINED tool (Read).
const body2 = apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  tools: [
    { name: "cc_memory", description: "pi memory", input_schema: { type: "object" } },
    { name: "Read", description: "r", input_schema: { type: "object" } },
  ],
});
check(
  "case 2: memory_20250818 marker is present (replaced cc_memory in place)",
  body2.tools.some((t) => t.type === "memory_20250818" && t.name === "memory"),
);
check(
  "case 2: last tool is still web_fetch_20250910 (B2 appended after memory swap)",
  body2.tools[body2.tools.length - 1].type === "web_fetch_20250910",
);
check(
  "case 2: NO server-side tool carries cache_control",
  !body2.tools.some((t) => t.cache_control && (t.type === "web_search_20250305" || t.type === "web_fetch_20250910" || t.type === "memory_20250818")),
);
check(
  "case 2: the Read user-defined tool carries the stable 1h marker",
  body2.tools.find((t) => t.name === "Read")?.cache_control?.ttl === "1h",
);
check(
  "case 2: the memory_20250818 entry itself does NOT carry input_schema",
  !body2.tools.find((t) => t.type === "memory_20250818").input_schema,
);

// Case 3: the engine already supplies web_fetch + web_search → no server-side variant appended.
// The last tool is the engine's own user-defined web_fetch, which safely carries the marker.
const body3 = apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  tools: [
    { name: "Read", description: "r", input_schema: { type: "object" } },
    { name: "web_search", description: "Cursor search", input_schema: { type: "object" } },
    { name: "web_fetch", description: "Cursor fetch", input_schema: { type: "object" } },
  ],
});
check(
  "case 3: no server-side web_search_20250305 appended (caller version wins)",
  !body3.tools.some((t) => t.type === "web_search_20250305"),
);
check(
  "case 3: no server-side web_fetch_20250910 appended (caller version wins)",
  !body3.tools.some((t) => t.type === "web_fetch_20250910"),
);
check(
  "case 3: last tool (caller web_fetch, user-defined) carries the stable 1h marker",
  body3.tools[body3.tools.length - 1].name === "web_fetch"
    && body3.tools[body3.tools.length - 1].input_schema
    && body3.tools[body3.tools.length - 1].cache_control?.ttl === "1h",
);

// Case 4: the engine sends NO user-defined tools (edge case — hypothetical, mostly
// a safety net). After apiRequestBody, body.tools has only server-side
// entries. Pass 2 should decline to mark anything (no user-defined tool to
// receive the marker); Pass 3 still marks system[last].
const body5 = apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
});
check(
  "case 5: no user-defined tool → zero cache_control on server-side tools",
  !body5.tools.some((t) => t.cache_control),
);
check(
  "case 5: system[last] still carries the stable 1h marker (Pass 3)",
  body5.system[body5.system.length - 1].cache_control?.ttl === "1h",
);

// Case 6: cache_control counter never exceeds 4 (Anthropic's limit) across every case.
function countBreakpoints(body) {
  let n = 0;
  const scan = (b) => { if (b && b.cache_control) n += 1; };
  if (Array.isArray(body.system)) body.system.forEach(scan);
  if (Array.isArray(body.tools)) body.tools.forEach(scan);
  for (const m of body.messages || []) if (Array.isArray(m?.content)) m.content.forEach(scan);
  return n;
}
check(
  "case 6: total cache_control markers never exceed 4 across every case",
  [body1, body2, body3, body5].every((b) => countBreakpoints(b) <= 4),
);

process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
