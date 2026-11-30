/**
 * §49 2026-10-31 — proof: the engine's single-moving cache_control marker is
 * stripped and replaced with TWO rolling markers at [N-3] and [N-1], so
 * cache hits survive the dominant +2-message-per-turn growth pattern.
 *
 * Three layers:
 *   A. Source-shape asserts on claude-desktop.mjs (strip step present,
 *      unconditional Pass 4 with [N-3] and [N-1], §49 marker).
 *   B. Runtime: simulate a two-turn conversation. Verify that after §49
 *      transformation, turn T+1's marker at [N-3] has IDENTICAL content
 *      hash to turn T's marker at [N-1] — the cache-hit condition.
 *   C. Breakpoint cap regression: a request with already-maxed tools+system
 *      markers (3 of 4 used) correctly adds only ONE message marker.
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const SRC = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");

const checks = [];
const check = (name, cond, note = "") => checks.push({ name, pass: !!cond, note });

// ===== A: source shape =====
// §74: the pre-step now runs as Pass 0, BEFORE Pass 1-3 (it used to run after
// Pass 3, which dropped the system breakpoint when the engine sent four markers; the
// behaviour is proven by _proof_cache_markers case D). Check code, not comments.
{
  const iPass0 = SRC.search(/Pass 0: strip the engine's message markers/);
  const iKeepLast = SRC.indexOf("if (idx === lastIdx) return block;");
  const iPass1 = SRC.indexOf("// Pass 1: upgrade any pre-existing marker on tools/system to 1h in place.");
  check(
    "A1: §49 PRE-STEP strips the caller's message AND extra-system markers, as Pass 0 before Pass 1",
    iPass0 > 0 && iKeepLast > iPass0 && iPass1 > iKeepLast,
  );
}
check(
  "A2: strip loop removes cache_control from message content blocks",
  /body\.messages = body\.messages\.map\(\(msg\) => \{[\s\S]*?const stripped = msg\.content\.map\(\(block\) => \{[\s\S]*?if \(!block \|\| typeof block !== "object" \|\| !block\.cache_control\) return block;[\s\S]*?const \{ cache_control: _removed, \.\.\.rest \} = block;[\s\S]*?return rest;/m.test(SRC),
);
check(
  "A3: Pass 4 NO LONGER guarded by startedWithNoMarkers",
  !/if \(startedWithNoMarkers\) \{[\s\S]*?priorIndex[\s\S]*?messages\[priorIndex\]/m.test(SRC),
);
check(
  "A4: §49 places marker at [N-3]",
  /const nMinus3 = messages\.length - 3;/m.test(SRC) &&
    /if \(nMinus3 >= 0 && cacheBreakpoints\(body\) < 4\) \{[\s\S]*?messages\[nMinus3\] = \{/m.test(SRC),
);
check(
  "A5: §49 places marker at [N-1]",
  /const nMinus1 = messages\.length - 1;/m.test(SRC) &&
    /if \(nMinus1 >= 0 && cacheBreakpoints\(body\) < 4\) \{[\s\S]*?messages\[nMinus1\] = \{/m.test(SRC),
);
check(
  "A6: §49 marker present in code",
  /\u00a749 2026-10-31/m.test(SRC),
);
check(
  "A7: breakpoint cap check preserved on both marker placements",
  (SRC.match(/cacheBreakpoints\(body\) < 4/g) || []).length >= 4,
);

// ===== B: runtime simulation — cache hit alignment =====

// Replicate the strip + place logic inline.
const STABLE_TTL = { type: "ephemeral", ttl: "1h" };
const ROLLING_TTL = { type: "ephemeral" };

function hasMarker(b) { return b && typeof b === "object" && b.cache_control; }
function cacheBreakpoints(body) {
  let count = 0;
  const scan = (b) => { if (hasMarker(b)) count += 1; };
  if (Array.isArray(body.system)) body.system.forEach(scan);
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (Array.isArray(m?.content)) m.content.forEach(scan);
  }
  if (Array.isArray(body.tools)) body.tools.forEach(scan);
  return count;
}

function applyS49(body) {
  // Strip the engine's message markers
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg) => {
      if (!Array.isArray(msg?.content)) return msg;
      const stripped = msg.content.map((block) => {
        if (!hasMarker(block)) return block;
        const { cache_control: _r, ...rest } = block;
        return rest;
      });
      return { ...msg, content: stripped };
    });
  }
  // §49 revised: strip the engine's extra system markers so system[last] is the only one
  if (Array.isArray(body.system) && body.system.length > 0) {
    const lastIdx = body.system.length - 1;
    body.system = body.system.map((block, idx) => {
      if (idx === lastIdx) return block;
      if (!hasMarker(block)) return block;
      const { cache_control: _r, ...rest } = block;
      return rest;
    });
  }
  const messages = body.messages;
  const nMinus1 = messages.length - 1;
  const nMinus3 = messages.length - 3;
  if (nMinus3 >= 0 && cacheBreakpoints(body) < 4) {
    const prior = messages[nMinus3];
    const content = Array.isArray(prior.content)
      ? prior.content.map((b) => ({ ...b })) : [{ type: "text", text: String(prior.content || "") }];
    if (content.length) content[content.length - 1] = { ...content[content.length - 1], cache_control: ROLLING_TTL };
    messages[nMinus3] = { ...prior, content };
  }
  if (nMinus1 >= 0 && cacheBreakpoints(body) < 4) {
    const last = messages[nMinus1];
    const content = Array.isArray(last.content)
      ? last.content.map((b) => ({ ...b })) : [{ type: "text", text: String(last.content || "") }];
    if (content.length) content[content.length - 1] = { ...content[content.length - 1], cache_control: ROLLING_TTL };
    messages[nMinus1] = { ...last, content };
  }
  return body;
}

// Simulate Anthropic's cache hash: CONTENT from start through the marker
// position. cache_control is a cache-point metadata signal, NOT part of the
// content hash (otherwise adding a marker would always miss the cache the
// first request wrote). Strip cache_control from each content block before
// hashing so our test matches Anthropic's actual behavior.
function hashPrefix(messages, markerIdx) {
  const h = createHash("sha256");
  for (let i = 0; i <= markerIdx; i += 1) {
    const msg = messages[i];
    const stripped = {
      ...msg,
      content: Array.isArray(msg?.content)
        ? msg.content.map((b) => {
            if (!b || typeof b !== "object" || !b.cache_control) return b;
            const { cache_control: _r, ...rest } = b;
            return rest;
          })
        : msg.content,
    };
    h.update(JSON.stringify(stripped));
  }
  return h.digest("hex").slice(0, 16);
}

function findMarkerIdxs(body) {
  const idxs = [];
  for (let i = 0; i < body.messages.length; i += 1) {
    const msg = body.messages[i];
    if (Array.isArray(msg?.content) && msg.content.some(hasMarker)) idxs.push(i);
  }
  return idxs;
}

// Turn T: 20 messages, the engine placed marker at [19] (last message).
function buildTurnT() {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `m${i}`, ...(i === 19 ? { cache_control: { type: "ephemeral" } } : {}) }],
  }));
  return { tools: [], system: [{ type: "text", text: "sys" }], messages };
}

// Turn T+1: 22 messages (added user+assistant pair). the engine placed marker at [21].
function buildTurnT1(turnTMessages) {
  const messages = turnTMessages.map((m) => ({
    ...m,
    content: m.content.map((b) => { const { cache_control: _r, ...rest } = b; return rest; }),
  }));
  messages.push({ role: "user", content: [{ type: "text", text: `m20` }] });
  messages.push({ role: "assistant", content: [{ type: "text", text: `m21`, cache_control: { type: "ephemeral" } }] });
  return { tools: [], system: [{ type: "text", text: "sys" }], messages };
}

// B1: Without §49 (the engine's single-moving marker), cache misses between turns
{
  const turnT = buildTurnT();
  const turnT1 = buildTurnT1(turnT.messages);
  const turnTMarkerIdx = findMarkerIdxs(turnT)[0];
  const turnT1MarkerIdx = findMarkerIdxs(turnT1)[0];
  check("B1a: pre-§49 turn T has marker at [19]", turnTMarkerIdx === 19);
  check("B1b: pre-§49 turn T+1 has marker at [21]", turnT1MarkerIdx === 21);
  const hashT = hashPrefix(turnT.messages, 19);
  const hashT1 = hashPrefix(turnT1.messages, 21);
  check("B1c: pre-§49 hash T ≠ hash T+1 → cache MISS", hashT !== hashT1);
}

// B2: With §49, markers go at [N-3] and [N-1]. Turn T+1's [N-3] marker aligns with turn T's [N-1].
{
  const turnT = applyS49(buildTurnT());
  const turnT1 = applyS49(buildTurnT1(buildTurnT().messages));
  const turnTIdxs = findMarkerIdxs(turnT);  // should be [17, 19]
  const turnT1Idxs = findMarkerIdxs(turnT1); // should be [19, 21]
  check("B2a: post-§49 turn T has markers at [N-3, N-1] = [17, 19]",
    JSON.stringify(turnTIdxs) === "[17,19]");
  check("B2b: post-§49 turn T+1 has markers at [19, 21]",
    JSON.stringify(turnT1Idxs) === "[19,21]");

  // The cache-hit condition: turn T+1's [19] marker must have the same
  // content-hash as turn T's [19] marker.
  const hashT_at19 = hashPrefix(turnT.messages, 19);
  const hashT1_at19 = hashPrefix(turnT1.messages, 19);
  check("B2c: hash at [19] identical across turns → CACHE HIT via [N-3]",
    hashT_at19 === hashT1_at19);

  // Turn T+1's [21] is fresh - that's the write path, correct behavior.
  const hashT1_at21 = hashPrefix(turnT1.messages, 21);
  check("B2d: hash at [21] of turn T+1 is NEW (fresh cache write)",
    hashT1_at21 !== hashT_at19);
}

// B3: Strip removed the engine's cache_control (regression check)
{
  const turnT1 = applyS49(buildTurnT1(buildTurnT().messages));
  // The marker the engine had placed at [21] should have been stripped THEN replaced
  // via Pass 4. The content at [21] should still have ONE cache_control
  // (ours, not the engine's), but no stale state.
  const idx21 = turnT1.messages[21];
  const markers21 = idx21.content.filter(hasMarker);
  check("B3: after §49, message[21] has exactly 1 cache_control (ours)", markers21.length === 1);
}

// ===== C: breakpoint cap regression =====
{
  // Body with 3 markers already (1 tool + 2 system) — Pass 4 should add only ONE.
  const body = {
    tools: [{ name: "t", cache_control: STABLE_TTL }],
    system: [{ type: "text", text: "a", cache_control: STABLE_TTL }, { type: "text", text: "b", cache_control: STABLE_TTL }],
    messages: Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${i}` }],
    })),
  };
  applyS49(body);
  check("C1: 3-pre-marker body (post-revised-§49) ends at 4 breakpoints (strip system[0] → room for both message markers)",
    cacheBreakpoints(body) === 4);
  // Revised §49 strips the engine's extra system markers so BOTH [N-3] and [N-1] fit.
  // Breakdown: tools:1 + system:1 (stripped system[0], kept system[1]=last) + messages:2 = 4
  const msgIdxs = findMarkerIdxs(body);
  check("C2: both [N-3]=7 and [N-1]=9 message markers placed under cap",
    JSON.stringify(msgIdxs) === "[7,9]");
  // Verify the system strip: system[0] no longer has a marker, system[1] still does
  check("C3: system[0] stripped, system[1] (= last) still has marker",
    !hasMarker(body.system[0]) && hasMarker(body.system[1]));
}

// D: edge case — too few messages for [N-3]
{
  const body = {
    tools: [], system: [{ type: "text", text: "sys" }],
    messages: [{ role: "user", content: [{ type: "text", text: "only-one" }] }],
  };
  applyS49(body);
  // nMinus3 = -2 (skip), nMinus1 = 0 (place)
  const msgIdxs = findMarkerIdxs(body);
  check("D1: single-message turn gets only [N-1] marker", JSON.stringify(msgIdxs) === "[0]");
}

console.log("\n== §49 cache-marker-fix proof ==");
let pass = 0, fail = 0;
for (const r of checks) {
  console.log(`${r.pass ? "  OK  " : "FAIL  "} ${r.name}${r.note ? "  — " + r.note : ""}`);
  r.pass ? pass++ : fail++;
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
