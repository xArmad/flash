/**
 * @proof-kind offline
 *
 * §69r 2026-11-06 — proof for server-side usage-history persistence +
 * webview seeding.
 *
 * Owner, 2026-11-06 15:58 local:
 *   > wtf is 'usage is flat on this window' supposed to mean? it doesn't
 *   > give me a rate at all and why does it say 'measuring burn rate'
 *   > for a long a time and i have to come back to see where it's at
 *
 * Two problems fixed; three proofs below:
 *
 *   1. `appendUsageHistory` (server-side) dedupes and caps correctly, so
 *      an idle account doesn't blow up meta.json.
 *   2. The seeded history flows through the HTML (`data-hist` attribute
 *      on the account's first meter) and the client can parse it back
 *      into Theil-Sen samples.
 *   3. A cold panel open with ONLY the server's history (no in-memory
 *      ring) produces a correct burn-rate estimate immediately — the
 *      user's "have to come back to see where it's at" is eliminated.
 */

import assert from "node:assert/strict";
import vm from "node:vm";
import { appendUsageHistory } from "./claude-accounts.mjs";
import * as control from "./flash-switch/control.js";
import { computeBurnRate } from "./flash-switch/burn-rate.mjs";

const results = {};

// ---------------------------------------------------------------------
// 1. appendUsageHistory dedupe, cap, and missing-exact handling.
// ---------------------------------------------------------------------
{
  const startT = 1_700_000_000_000;
  let buf = [];
  // 10 identical readings over 15 min — all but one should collapse by
  // dedupe (nearlyEqual + replace-within).
  for (let i = 0; i < 10; i += 1) {
    buf = appendUsageHistory(buf, { fiveHourExact: 0.30, weekExact: 0.07 }, startT + i * 90_000);
  }
  assert.ok(buf.length <= 2, `dedupe should collapse flat run, got ${buf.length}`);

  // A movement in the exact fraction forces a new row.
  buf = appendUsageHistory(buf, { fiveHourExact: 0.3200, weekExact: 0.07 }, startT + 20 * 60_000);
  assert.ok(buf.length >= 2, "movement must append a new row");

  // Null-only payloads are skipped.
  const before = buf.length;
  buf = appendUsageHistory(buf, { fiveHourExact: null, weekExact: null }, startT + 30 * 60_000);
  assert.equal(buf.length, before, "null-only usage must not pollute history");

  // Capacity cap holds. 600 forced-distinct samples trim to 500.
  let big = [];
  for (let i = 0; i < 600; i += 1) {
    big = appendUsageHistory(big, { fiveHourExact: i / 1000, weekExact: null }, startT + i * 60_000);
  }
  assert.ok(big.length <= 500, `cap must hold at 500, got ${big.length}`);

  // Max-age trim: samples older than 24 h are dropped.
  let aged = [];
  aged = appendUsageHistory(aged, { fiveHourExact: 0.10, weekExact: null }, startT);
  aged = appendUsageHistory(aged, { fiveHourExact: 0.20, weekExact: null }, startT + 25 * 60 * 60 * 1000);
  assert.equal(aged.length, 1, "25 h old sample must be aged out");

  results.appendUsageHistory = {
    flatDedupe: buf.length,
    cap600: big.length,
    agedOut: aged.length,
  };
}

// ---------------------------------------------------------------------
// 2. data-hist attribute is emitted on the first meter (fiveHour / rolling)
//    and parses cleanly.
// ---------------------------------------------------------------------
{
  const now = Date.now();
  const history = [];
  // 60 samples over the last 60 min, steady 1 %/min burn, fiveHour.
  for (let i = 0; i < 60; i += 1) {
    const t = now - (60 - i) * 60_000;
    history.push([t, 0.10 + i * 0.01, 0.07]);
  }
  const html = control.panelHtml({
    on: true,
    control: {
      active: "a1",
      accounts: [{
        id: "a1",
        label: "A",
        plan: "Max",
        usage: {
          fiveHour: 70,
          fiveHourExact: 0.70,
          week: 7,
          weekExact: 0.07,
          fiveHourResetsAt: new Date(now + 60 * 60_000).toISOString(),
          weekResetsAt: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
        },
        usageHistory: history,
        enabled: true,
        selected: true,
      }],
      go: [],
      routing: { claude: "order", go: "order" },
    },
    error: "",
    nonce: "abc",
    skillCap: null,
  });

  const match = html.match(/data-key="fiveHour"[^>]*data-hist="([^"]+)"/);
  assert.ok(match, "fiveHour meter must carry data-hist");
  const parsed = JSON.parse(match[1].replace(/&quot;/g, '"'));
  assert.ok(Array.isArray(parsed) && parsed.length === 60, `expected 60 samples, got ${parsed?.length}`);
  assert.equal(parsed[0].length, 3, "sample shape must be [t, five, week]");

  // Other meters must NOT carry the payload (avoid duplication).
  const weekHistMatch = html.match(/data-key="week"[^>]*data-hist="/);
  assert.equal(weekHistMatch, null, "week meter must not duplicate data-hist");

  results.dataHistEmission = { present: true, samples: parsed.length };
}

// ---------------------------------------------------------------------
// 3. A cold webview open — empty in-memory ring, non-empty data-hist —
//    seeds the regression and produces an accurate burn rate on the
//    first paint. This is the "have to come back" case the owner hit.
// ---------------------------------------------------------------------
{
  const now = Date.now();
  // Simulate the server history: 30 samples over 30 min, 2 %/min burn,
  // ending at the current observation. In the real cold-open case the
  // server-shipped history's LAST sample is the value that matches the
  // currently-displayed percent — the server writes the history AND
  // writes meta.json's usage together on each refresh, so the two are
  // always consistent on panel open.
  const serverHistory = [];
  for (let i = 0; i < 30; i += 1) {
    const t = now - (29 - i) * 60_000;
    serverHistory.push([t, 0.30 + i * 0.02, 0.07]);
  }
  const lastFive = serverHistory[serverHistory.length - 1][1]; // 0.88
  const html = control.panelHtml({
    on: true,
    control: {
      active: "a1",
      accounts: [{
        id: "a1",
        label: "A",
        plan: "Max",
        usage: {
          fiveHour: Math.round(lastFive * 100),
          fiveHourExact: lastFive,
          week: 7,
          weekExact: 0.07,
          fiveHourResetsAt: new Date(now + 60 * 60_000).toISOString(),
          weekResetsAt: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
        },
        usageHistory: serverHistory,
        enabled: true,
        selected: true,
      }],
      go: [],
      routing: { claude: "order", go: "order" },
    },
    error: "",
    nonce: "abc",
    skillCap: null,
  });

  // Extract the <script> and run the seeding + computeBurnRate under VM
  // with an empty webview state — this is the cold-open case.
  const scriptMatch = html.match(/<script nonce=[^>]+>([\s\S]*?)<\/script>/);
  const scriptBody = scriptMatch[1];
  // The <script> body expects a DOM. Give it a minimal shim that returns
  // just our one fiveHour meter with its data-hist, and capture what
  // text the eta element gets set to.
  let etaText = null;
  const trace = [];
  const meterEl = {
    dataset: { uid: "claude:a1", key: "fiveHour", hist: JSON.stringify(serverHistory) },
    querySelector(sel) {
      trace.push("meter.qs " + sel);
      if (sel === ".meter-value") return {
        textContent: Math.round(lastFive * 100) + "% used",
        dataset: { exact: String(lastFive) },
      };
      if (sel === ".eta") {
        const etaStub = {};
        Object.defineProperty(etaStub, "textContent", {
          set(v) { trace.push("eta.set " + v); etaText = v; },
          get() { return etaText || ""; },
        });
        Object.defineProperty(etaStub, "className", { set(_v) {}, get() { return ""; } });
        return etaStub;
      }
      if (sel === ".reset") return null;
      if (sel === ".meter-label") return { textContent: "Current session" };
      return null;
    },
  };
  const paceEl = { textContent: "", className: "pace" };
  const dom = {
    querySelectorAll(sel) {
      if (sel === ".meter") return [meterEl];
      return [];
    },
    querySelector(sel) {
      if (sel.startsWith(".pace")) return paceEl;
      if (sel.startsWith(".meter[data-uid=") && sel.includes("[data-hist]")) return meterEl;
      return null;
    },
    getElementById() { return null; },
    addEventListener() {},
  };
  const ctx = {
    console, Date, Math, Number, Array, JSON, Set,
    CSS: { escape: (s) => s.replace(/"/g, '\\"') },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    document: dom,
    window: { scrollTo: () => {}, addEventListener: () => {}, scrollY: 0 },
    setTimeout, clearTimeout,
    acquireVsCodeApi: () => ({
      getState: () => ({}),               // cold open — no local ring
      setState: () => {},
      postMessage: () => {},
    }),
  };
  vm.createContext(ctx);
  try {
    vm.runInContext(scriptBody, ctx, { timeout: 2000 });
  } catch (e) {
    throw new Error(`webview script threw: ${e.message}`);
  }

  // The ETA must NOT say "Measuring…" — that was the bug we are fixing.
  if (etaText === null) {
    console.error("DEBUG etaText=null; lastFive=", lastFive, "now=", now);
    console.error("TRACE", trace);
  }
  assert.ok(etaText !== null, "eta text was never set");
  assert.ok(!/Measuring/i.test(etaText),
    `cold open should NOT show "Measuring…" with seeded history; got "${etaText}"`);
  // And it must not have printed the removed "Usage is flat on this window." copy.
  assert.ok(!/flat on this window/i.test(etaText),
    `old flat copy must be gone; got "${etaText}"`);

  // Independent sanity: given the same seeded history, computeBurnRate
  // recovers the slope accurately.
  const samples = serverHistory.map((s) => [s[0], s[1]]);
  const burn = computeBurnRate(samples, { currentExact: lastFive, now });
  assert.equal(burn.reason, "ok", `burn reason "${burn.reason}" expected "ok"`);
  const expectedSlopePerMs = 0.02 / 60_000; // 2 %/min
  const slopeErr = Math.abs(burn.slope - expectedSlopePerMs) / expectedSlopePerMs;
  assert.ok(slopeErr < 0.05, `seeded slope err ${(slopeErr * 100).toFixed(2)} % > 5 %`);

  results.coldOpenSeed = {
    etaText,
    burnSlopeErrorPct: Math.round(slopeErr * 10000) / 100,
    burnConfidence: Math.round(burn.confidence * 1000) / 1000,
  };
}

console.log(JSON.stringify(results, null, 2));
