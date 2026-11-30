/**
 * §46 2026-10-31 — proof: cache_control marker inventory (count + positions)
 * is captured in the wire log so the next Bug A drift pair reveals whether
 * marker positions shifted.
 *
 * Two layers:
 *   A. Source-shape asserts on claude-desktop.mjs — describeCacheMarkers
 *      function exists with the right return shape, noteWire extended with
 *      markerInfo param, successful-fetch call site passes it.
 *   B. Runtime: build synthetic bodies with varying marker placements,
 *      verify describeCacheMarkers counts and positions correctly, and
 *      show how a drift pair would surface the position shift.
 */

import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");

const checks = [];
const check = (name, cond, note = "") => checks.push({ name, pass: !!cond, note });

// ===== A: source shape =====
check(
  "A1: describeCacheMarkers function defined",
  /function describeCacheMarkers\(body\) \{/m.test(SRC),
);
check(
  "A2: describeCacheMarkers returns the right fields",
  /return \{ markerCount: total, markersInTools: inTools, markersInSystem: inSystem, markerMsgIdxs: msgIdxs \};/m.test(SRC),
);
check(
  // §74d: named fields; behaviour in _proof_s74d_wire_row.mjs W1.
  "A3: noteWire takes a markerInfo field",
  /export function noteWire\(\{[^}]*\bmarkerInfo\b[^}]*\} = \{\}\)/m.test(SRC),
);
check(
  "A4: noteWire row sets markerCount when present",
  /if \(typeof markerInfo\.markerCount === "number"\) row\.markerCount = markerInfo\.markerCount;/m.test(SRC),
);
check(
  "A5: noteWire row sets markersInTools when present",
  /if \(typeof markerInfo\.markersInTools === "number"\) row\.markersInTools = markerInfo\.markersInTools;/m.test(SRC),
);
check(
  "A6: noteWire row sets markersInSystem when present",
  /if \(typeof markerInfo\.markersInSystem === "number"\) row\.markersInSystem = markerInfo\.markersInSystem;/m.test(SRC),
);
check(
  "A7: noteWire row sets markerMsgIdxs when present",
  /if \(Array\.isArray\(markerInfo\.markerMsgIdxs\)\) row\.markerMsgIdxs = markerInfo\.markerMsgIdxs;/m.test(SRC),
);
check(
  "A8: successful-fetch call site builds markerInfo and passes it",
  /const markerInfo = describeCacheMarkers\(body\);/m.test(SRC) &&
    // §153: the call gained fields after markerInfo; accept any call that
    // passes it and closes the object (fired or message_stop row).
    /noteWire\(\{[\s\S]{0,900}?\bmarkerInfo\b[\s\S]{0,300}?\}\)/.test(SRC),
);
check(
  "A9: at least 3 §46 markers",
  (SRC.match(/\u00a746 2026-10-31/g) || []).length >= 3,
);

// ===== B: runtime model of describeCacheMarkers =====
// Rebuild the function inline so the proof runs without importing (which
// would run module side effects).
function describeCacheMarkers(body) {
  let total = 0, inTools = 0, inSystem = 0;
  const msgIdxs = [];
  const hasMarker = (block) => block && typeof block === "object" && block.cache_control;
  if (Array.isArray(body.tools)) for (const t of body.tools) if (hasMarker(t)) { inTools += 1; total += 1; }
  if (Array.isArray(body.system)) for (const b of body.system) if (hasMarker(b)) { inSystem += 1; total += 1; }
  if (Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i += 1) {
      const msg = body.messages[i];
      if (!Array.isArray(msg?.content)) continue;
      for (const block of msg.content) {
        if (hasMarker(block)) { msgIdxs.push(i); total += 1; break; }
      }
    }
  }
  return { markerCount: total, markersInTools: inTools, markersInSystem: inSystem, markerMsgIdxs: msgIdxs };
}

// B1: Standard 4-marker layout: tools-end, system-end, msgs[N-2], msgs[N-1]
{
  const body = {
    tools: [
      { name: "a" },
      { name: "b", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    system: [
      { type: "text", text: "sys-stable", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "m0" }] },
      { role: "assistant", content: [{ type: "text", text: "m1" }] },
      { role: "user", content: [{ type: "text", text: "m2", cache_control: { type: "ephemeral" } }] },
      { role: "assistant", content: [{ type: "text", text: "m3", cache_control: { type: "ephemeral" } }] },
    ],
  };
  const info = describeCacheMarkers(body);
  check("B1a: total count = 4", info.markerCount === 4);
  check("B1b: markersInTools = 1", info.markersInTools === 1);
  check("B1c: markersInSystem = 1", info.markersInSystem === 1);
  check("B1d: markerMsgIdxs = [2,3]", JSON.stringify(info.markerMsgIdxs) === "[2,3]");
}

// B2: Simulate the Bug A drift pair — "position shift" hypothesis
{
  // Prior turn: markers on msgs[18] and msgs[19]
  const prior = {
    tools: [{ name: "a", cache_control: {} }],
    system: [{ type: "text", text: "sys", cache_control: {} }],
    messages: Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${i}`, ...(i === 18 || i === 19 ? { cache_control: {} } : {}) }],
    })),
  };
  const infoPrior = describeCacheMarkers(prior);
  check("B2a: prior turn has markerMsgIdxs [18,19]", JSON.stringify(infoPrior.markerMsgIdxs) === "[18,19]");

  // Next turn: the engine placed markers on msgs[20] and msgs[21] (added 2 new messages)
  // but ALSO left the old markers in place on msgs[18] and msgs[19]
  const next = {
    tools: [{ name: "a", cache_control: {} }],
    system: [{ type: "text", text: "sys", cache_control: {} }],
    messages: Array.from({ length: 22 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${i}`, ...([18, 19, 20, 21].includes(i) ? { cache_control: {} } : {}) }],
    })),
  };
  const infoNext = describeCacheMarkers(next);
  check("B2b: next turn has markerMsgIdxs [18,19,20,21]", JSON.stringify(infoNext.markerMsgIdxs) === "[18,19,20,21]");
  check("B2c: next turn total markerCount = 6", infoNext.markerCount === 6);
  // > 4 markers means Anthropic silently drops some. The log would make
  // this visible: 6 total markers, 4 in messages, obvious issue.
  check("B2d: markerCount > 4 is a flag for Bug A", infoNext.markerCount > 4);

  // Position shift computation (what a §47 fix would do):
  const added = infoNext.markerMsgIdxs.filter((i) => !infoPrior.markerMsgIdxs.includes(i));
  const removed = infoPrior.markerMsgIdxs.filter((i) => !infoNext.markerMsgIdxs.includes(i));
  check("B2e: diff shows added=[20,21] removed=[]", JSON.stringify(added) === "[20,21]" && JSON.stringify(removed) === "[]");
}

// B3: Alternative hypothesis — the engine strips old markers before placing new ones
{
  // Next turn: the engine placed markers on msgs[20] and msgs[21], removed the old
  // ones. The prefix cache up to msgs[19] should still hit, since the
  // CONTENT at those positions is identical.
  const next = {
    tools: [{ name: "a", cache_control: {} }],
    system: [{ type: "text", text: "sys", cache_control: {} }],
    messages: Array.from({ length: 22 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${i}`, ...([20, 21].includes(i) ? { cache_control: {} } : {}) }],
    })),
  };
  const infoNext = describeCacheMarkers(next);
  check("B3a: markerMsgIdxs = [20,21] after strip-and-replace", JSON.stringify(infoNext.markerMsgIdxs) === "[20,21]");
  check("B3b: markerCount = 4 (tools+sys+2 msgs)", infoNext.markerCount === 4);
  // If drift still happens with markerCount=4 and no position overflow, the
  // real cause is content modification before the marker position, not the
  // marker itself.
}

console.log("\n== §46 marker census proof ==");
let pass = 0, fail = 0;
for (const r of checks) {
  console.log(`${r.pass ? "  OK  " : "FAIL  "} ${r.name}${r.note ? "  — " + r.note : ""}`);
  r.pass ? pass++ : fail++;
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
