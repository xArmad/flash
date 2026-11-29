/**
 * §41 2026-10-30 — proof: wire-log now captures systemChars + toolsChars
 * so Bug A (cache invalidation on identical-looking message array) is
 * self-diagnosing on the next occurrence.
 *
 * Evidence shaped the fix: on 2026-10-31T00:09:50.998Z the request to
 * Anthropic had `promptChars=3,148,235` (messages-only, +1,985 chars from
 * the preceding request), but Anthropic saw input tokens jump from 708k
 * to 899k with cacheRead=0 — a ~190k-token invalidation that cannot have
 * come from 1,985 chars of messages. The system prompt or tools array
 * must have changed. The current wire log does not record either, so the
 * only way to confirm is to reproduce the bug (at $4.50/shot). §41 adds
 * those two fields so the next occurrence tells us which segment changed.
 *
 * Three shape-asserts on the source and one runtime diff:
 *   A. noteWire signature extended with systemChars, toolsChars parameters
 *   B. row includes systemChars/toolsChars when provided
 *   C. The successful-fetch call site passes both from body.system/body.tools
 *   D. Simulate two consecutive request rows with the SAME messages array
 *      but DIFFERENT tools arrays. Verify the toolsChars field alone
 *      changed, pinpointing the cause as "tools grew."
 */

import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");

const checks = [];
const check = (name, cond, note = "") => checks.push({ name, pass: !!cond, note });

// ---- A: noteWire signature extended ----
check(
  // §74d: named fields; behaviour is checked by _proof_s74d_wire_row.mjs W1.
  "A1: noteWire takes systemChars + toolsChars fields",
  /export function noteWire\(\{[^}]*\bsystemChars, toolsChars\b[^}]*\} = \{\}\)/m.test(SRC),
);
check(
  "A2: §41 marker on noteWire",
  /\u00a741 2026-10-30: separate `systemChars` \+ `toolsChars`/m.test(SRC),
);

// ---- B: row serialization includes the two new fields ----
check(
  "B1: row.systemChars set when systemChars truthy",
  /if \(systemChars\) row\.systemChars = systemChars;/m.test(SRC),
);
check(
  "B2: row.toolsChars set when toolsChars truthy",
  /if \(toolsChars\) row\.toolsChars = toolsChars;/m.test(SRC),
);

// ---- C: successful-fetch call site passes body.system / body.tools lengths ----
check(
  "C1: call site computes sysBytes from body.system",
  /const sysBytes = JSON\.stringify\(body\.system \|\| \[\]\)\.length;/m.test(SRC),
);
check(
  "C2: call site computes toolBytes from body.tools",
  /const toolBytes = JSON\.stringify\(body\.tools \|\| \[\]\)\.length;/m.test(SRC),
);
check(
  "C3: noteWire call passes sysBytes + toolBytes (trailing args from §46 allowed)",
  // §61: the messages length moved into `const promptChars = ...` (reused by
  // the keepalive arm); the call is otherwise unchanged.
  /noteWire\(\{ model, effort, status: response\.status, promptChars, transport: "api", requestId, systemChars: sysBytes, toolsChars: toolBytes[^}]*\}\);/m.test(SRC)
    && /const promptChars = JSON\.stringify\(body\.messages \|\| \[\]\)\.length;/.test(SRC),
);

// ---- D: runtime model — simulate the Bug A scenario (tools grew, messages barely moved) ----
// Rebuild a lite noteWire model that captures row-writes to an array.
const rows = [];
function modelNoteWire(_m, _e, status, promptChars, transport, _u, requestId, systemChars, toolsChars) {
  const row = { at: new Date().toISOString(), status };
  if (promptChars) row.promptChars = promptChars;
  if (systemChars) row.systemChars = systemChars;
  if (toolsChars) row.toolsChars = toolsChars;
  if (transport) row.transport = transport;
  if (requestId) row.requestId = String(requestId);
  rows.push(row);
}

// Simulate two consecutive requests. The messages array barely changes
// (tool_result appended = +1,985 chars). The tools array GROWS (a
// deferred tool loaded = +X large). The system stays identical.
const bodyA = {
  messages: ["m1", "m2", "m3"],
  system: ["sys-stable-x1000"],
  tools: ["t1", "t2"], // small
};
const bodyB = {
  messages: ["m1", "m2", "m3", "tool_result_approx_1985_chars"],
  system: ["sys-stable-x1000"],
  // Tools list grew by one large tool (simulated 100k char tool schema).
  tools: ["t1", "t2", "T_LARGE_" + "x".repeat(99990)],
};

modelNoteWire("m", "e", 200, JSON.stringify(bodyA.messages).length, "api", undefined, "req-A",
  JSON.stringify(bodyA.system).length, JSON.stringify(bodyA.tools).length);
modelNoteWire("m", "e", 200, JSON.stringify(bodyB.messages).length, "api", undefined, "req-B",
  JSON.stringify(bodyB.system).length, JSON.stringify(bodyB.tools).length);

const rowA = rows[0];
const rowB = rows[1];

check("D1: both rows have promptChars", typeof rowA.promptChars === "number" && typeof rowB.promptChars === "number");
check("D2: both rows have systemChars", typeof rowA.systemChars === "number" && typeof rowB.systemChars === "number");
check("D3: both rows have toolsChars", typeof rowA.toolsChars === "number" && typeof rowB.toolsChars === "number");

const promptDelta = rowB.promptChars - rowA.promptChars;
const systemDelta = rowB.systemChars - rowA.systemChars;
const toolsDelta = rowB.toolsChars - rowA.toolsChars;

// Pinpoint test: the growth is in toolsChars, NOT in promptChars or systemChars
check("D4: promptChars delta is small (just the tool_result)", promptDelta < 100, `promptDelta=${promptDelta}`);
check("D5: systemChars delta is zero (system identical)", systemDelta === 0, `systemDelta=${systemDelta}`);
check("D6: toolsChars delta is LARGE (tools grew)", toolsDelta > 50_000, `toolsDelta=${toolsDelta}`);

// This is the whole point of §41: a human (or script) reading the next
// pair of request rows can SEE which segment grew, instead of staring at
// a 190k-token cost-spike with no explanation.
check("D7: diagnostic clarity — tools is where it grew",
  Math.abs(toolsDelta) > Math.abs(promptDelta) && Math.abs(toolsDelta) > Math.abs(systemDelta));

console.log("\n== §41 wire-log system+tools proof ==");
let pass = 0, fail = 0;
for (const r of checks) {
  console.log(`${r.pass ? "  OK  " : "FAIL  "} ${r.name}${r.note ? "  — " + r.note : ""}`);
  r.pass ? pass++ : fail++;
}
console.log(`\n${pass} pass, ${fail} fail`);
console.log(`\nSimulated row A: ${JSON.stringify(rowA)}`);
console.log(`Simulated row B: ${JSON.stringify(rowB)}`);
console.log(`\nDeltas:  promptChars=${promptDelta}  systemChars=${systemDelta}  toolsChars=${toolsDelta}`);
process.exit(fail > 0 ? 1 : 0);
