/**
 * §69s 2026-11-07 — Proofs for the Context Usage popover hijack.
 *
 * Owner, 2026-11-06 23:23 local:
 *   > look at context usage, the little circle that shows if the context
 *   > is filling up, i've never seen it fill up at all and the max i've
 *   > seen on claude is around 300k, and not just that whenever i switch
 *   > to opencode and then i send a prompt, the context usage changes,
 *   > so it's basically fake and something is going on
 *
 * The owner's complaint has two parts. The passive-capture + probe (§69s
 * A, `bridge/claude-context-probe.mjs` + `recordAnthropicLimits` in
 * `bridge/claude-accounts.mjs`) give ground truth; this file proves the
 * HIJACK (§69s B, `bridge/patch-context-usage.mjs`) renders that ground
 * truth inside the existing popover WITHOUT violating the owner's hop-7
 * rule "the switch the customer sees lags, or a second control appears."
 *
 * ---------------------------------------------------------------------------
 * What we assert, and with what evidence
 *
 *   1. Patcher state machine — `unpatched` → `apply` → `patched` → `revert`
 *      → `unpatched`. Byte-identical pre- and post-revert.
 *
 *   2. Anchor refusal — a bundle missing the popover slot returns
 *      state `unknown`; `--apply` refuses with exit code 2. Protects the
 *      next Cursor update from a silent misapply.
 *
 *   3. IIFE under JSDOM:
 *      a. Claude branch — selected model "Opus 4.7", `/control` returns a
 *         row with `anthropicLimits.byModel['claude-opus-4-7'] = {
 *         inputTokenLimit: 1_000_000 }`. After attach(), the popover's
 *         tokensEl's PARENT has exactly ONE Flash overlay child before the
 *         tokens line, reading "Anthropic confirmed: 1M input (16% of
 *         real)". Native "~160.1K / 1M Tokens" line is untouched.
 *      b. Go branch — "Pi Flash Max" selected. Overlay reads
 *         "Model-specific denominator (switching models changes this)".
 *         No fake cross-check number — hop-7 compliant.
 *      c. Fallback — Claude selected but no anthropicLimits on the row.
 *         Overlay shows "Anthropic baseline: 200K input (80% of real)"
 *         (160.1K vs the 200K static default).
 *      d. Idempotency — attach() ran twice with the same inputs produces
 *         exactly one overlay (hop 7 double-control test).
 *      e. Repaint on model switch — swap the model picker's label from
 *         Opus to Sonnet; the overlay re-renders with the Sonnet limit
 *         (no accumulation of orphans).
 *
 * All tests run offline via `jsdom` (already in node_modules of the
 * flash-switch extension) OR via a hand-rolled DOM shim when jsdom isn't
 * available. Hand-rolled shim is preferred because it needs no npm
 * install and gives us finer control over timers.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  IIFE_BODY,
  IIFE_MARKER,
  LATEST_MARKER,
  ANY_MARKER_RE,
  ANCHOR_CLASS,
  detectState,
  DEFAULT_TARGET,
} from "./patch-context-usage.mjs";

const results = {};

// -------------------------------------------------------------------------
// 1. Patcher state machine under a synthetic bundle.
// -------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-ctxpatch-"));
  const target = path.join(tmpDir, "workbench.desktop.main.js");
  // Minimal "bundle" with the anchor class embedded. Enough to pass
  // detectState()'s sentinel check.
  const synthetic = `/*fake workbench*/\nvar _x = "stuff ${ANCHOR_CLASS} more stuff";\nconsole.log(_x);\n`;
  fs.writeFileSync(target, synthetic);

  // 1a. Initial state is unpatched.
  assert.equal(detectState(fs.readFileSync(target, "utf8")), "unpatched");

  // 1b. --apply flips it to patched-current.
  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, "")), "patch-context-usage.mjs");
  const out1 = JSON.parse(execFileSync(process.execPath, [script, "--apply", "--json", "--target", target], { encoding: "utf8" }));
  assert.equal(out1.ok, true);
  assert.equal(out1.action, "apply");
  assert.equal(out1.state, "patched-current");
  assert.ok(fs.existsSync(target + ".bak-context-usage"));
  assert.ok(fs.readFileSync(target, "utf8").includes(LATEST_MARKER));

  // 1c. Second --apply is a no-op.
  const out2 = JSON.parse(execFileSync(process.execPath, [script, "--apply", "--json", "--target", target], { encoding: "utf8" }));
  assert.equal(out2.action, "noop");
  // Only one marker present (no double-appended IIFE).
  const src = fs.readFileSync(target, "utf8");
  assert.equal((src.match(ANY_MARKER_RE) || []).length, 1);

  // 1d. --revert restores byte-identical.
  const beforeRevert = synthetic;
  const out3 = JSON.parse(execFileSync(process.execPath, [script, "--revert", "--json", "--target", target], { encoding: "utf8" }));
  assert.equal(out3.ok, true);
  assert.equal(out3.state, "unpatched");
  assert.equal(fs.readFileSync(target, "utf8"), beforeRevert);

  results.patcher = { apply: "patched-current", noopOnReapply: true, revert: "unpatched", byteIdenticalRestore: true };
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// -------------------------------------------------------------------------
// 1.5. Version-upgrade — bundle carries the OLD §69s-v1 marker. --apply
// strips the stale IIFE and installs the latest, without double-appending.
// -------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-ctxpatch-"));
  const target = path.join(tmpDir, "legacy.js");
  // Base = pre-patch bytes. Append a fake v1 marker + fake stale body so
  // the bundle looks like it was patched by §69s-v1. detectState should
  // report patched-stale and --apply should strip + reinstall.
  const base = `/*base*/\nvar _x = "${ANCHOR_CLASS}";\n`;
  const legacyMarker = ";/*flash-context-usage*/";
  const legacyBody = "(function(){/* pretend §69s-v1 body */})();";
  fs.writeFileSync(target, base + "\n" + legacyMarker + legacyBody + "\n");

  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, "")), "patch-context-usage.mjs");

  const reportStale = JSON.parse(execFileSync(process.execPath, [script, "--json", "--target", target], { encoding: "utf8" }));
  assert.equal(reportStale.state, "patched-stale", `legacy bundle should report patched-stale, got ${reportStale.state}`);

  const upgrade = JSON.parse(execFileSync(process.execPath, [script, "--apply", "--json", "--target", target], { encoding: "utf8" }));
  assert.equal(upgrade.ok, true);
  assert.equal(upgrade.action, "apply");
  assert.equal(upgrade.state, "patched-current");
  const after = fs.readFileSync(target, "utf8");
  const markerHits = after.match(ANY_MARKER_RE) || [];
  assert.equal(markerHits.length, 1, `exactly one marker should remain; got ${markerHits.length} (${markerHits.join(", ")})`);
  assert.equal(markerHits[0], LATEST_MARKER, "remaining marker should be the LATEST version");
  // Stale v1 body is gone.
  assert.ok(!after.includes("pretend §69s-v1 body"), "legacy IIFE body should be stripped");

  results.versionUpgrade = { reportedStale: true, upgradedToLatest: true, markerCount: markerHits.length };
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// -------------------------------------------------------------------------
// 2. Anchor refusal — bundle missing the sentinel returns 'unknown'.
// -------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-ctxpatch-"));
  const target = path.join(tmpDir, "no-anchor.js");
  fs.writeFileSync(target, "/* bundle without the sentinel */\nvar x = 1;\n");

  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, "")), "patch-context-usage.mjs");
  const outReport = JSON.parse(execFileSync(process.execPath, [script, "--json", "--target", target], { encoding: "utf8" }));
  assert.equal(outReport.state, "unknown");

  let threw = null;
  try {
    execFileSync(process.execPath, [script, "--apply", "--json", "--target", target], { encoding: "utf8" });
  } catch (err) {
    threw = err;
  }
  assert.ok(threw, "--apply on unknown bundle should exit non-zero");
  assert.equal(threw.status, 2, "exit code should be 2 (anchor-missing)");
  const errOut = JSON.parse(threw.stdout);
  assert.equal(errOut.ok, false);
  assert.equal(errOut.error, "anchor-missing");

  results.anchorRefusal = { unknownBundle: true, exitCode: 2 };
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// -------------------------------------------------------------------------
// 3. IIFE under a hand-rolled DOM shim.
// -------------------------------------------------------------------------

// Minimum viable DOM for the IIFE: Document, Element, querySelector(All),
// textContent, children, firstChild, insertBefore, removeChild, appendChild,
// classList, MutationObserver (no-op — we drive updates by calling attach()
// directly), setInterval (returns a token, doesn't fire), setTimeout (same),
// requestAnimationFrame (synchronous).
function makeElement(tag) {
  // §69s-v3: style shim records cssText writes so the proof can assert
  // overlay dot color = amber for unverified states. Plain {} dropped the
  // writes silently; the IIFE sets `.style.cssText = '...'` not individual
  // props. title is a plain string property, no shim needed.
  const style = { _cssText: "" };
  Object.defineProperty(style, "cssText", {
    get() { return this._cssText; },
    set(v) { this._cssText = String(v == null ? "" : v); },
    enumerable: true,
  });
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    parentNode: null,
    _text: "",
    _attrs: {},
    classList: null,
    style,
    title: "",
    __flashCtxRoot: undefined,
    __used: undefined, __lim: undefined, __src: undefined, __seen: undefined,
    get firstChild() { return this.children[0] || null; },
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join("");
    },
    set textContent(v) { this._text = String(v == null ? "" : v); this.children = []; },
    set className(v) { this._attrs.class = String(v); },
    get className() { return this._attrs.class || ""; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return this._attrs[k] == null ? null : this._attrs[k]; },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref == null ? this.children.length : this.children.indexOf(ref);
      this.children.splice(idx < 0 ? this.children.length : idx, 0, child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    querySelector(sel) {
      const all = this.querySelectorAll(sel);
      return all[0] || null;
    },
    querySelectorAll(sel) {
      // Support the selectors the IIFE uses:
      //   '.composer-input-blur-wrapper'
      //   'button, [role="button"]'
      //   '.ui-context-usage-tray'
      //   'div, span'
      const out = [];
      const needle = sel.trim();
      const all = [];
      function walk(node) {
        for (const c of node.children) { all.push(c); walk(c); }
      }
      walk(this);
      for (const n of all) {
        const cls = String(n._attrs.class || "");
        const role = n._attrs.role || "";
        if (needle === ".composer-input-blur-wrapper" && cls.indexOf("composer-input-blur-wrapper") >= 0) out.push(n);
        else if (needle === ".composer-context-usage-tray-slot" && cls.indexOf("composer-context-usage-tray-slot") >= 0) out.push(n);
        else if (needle === ".ui-context-usage-tray" && cls.indexOf("ui-context-usage-tray") >= 0) out.push(n);
        else if (needle === 'button, [role="button"]' && (n.tagName === "BUTTON" || role === "button")) out.push(n);
        else if (needle === "div, span" && (n.tagName === "DIV" || n.tagName === "SPAN")) out.push(n);
      }
      return out;
    },
    get isConnected() { return true; },
  };
  el.classList = {
    add(c) { const cs = new Set((el._attrs.class || "").split(/\s+/).filter(Boolean)); cs.add(c); el._attrs.class = Array.from(cs).join(" "); },
    contains(c) { return new Set((el._attrs.class || "").split(/\s+/).filter(Boolean)).has(c); },
  };
  return el;
}

function makeDoc() {
  const body = makeElement("body");
  const doc = {
    body,
    createElement: (tag) => makeElement(tag),
    querySelector(sel) { return body.querySelector(sel); },
    querySelectorAll(sel) { return body.querySelectorAll(sel); },
  };
  return doc;
}

// Build a synthetic popover matching main.js h0o output:
//   <div class="ui-context-usage-tray"><div class="row"><div>16% Full</div>
//    <div>~160.1K / 1M Tokens</div></div></div>
function buildPopover(doc, percentText, tokensText, summarizedTokens = null, newAnchor = false) {
  const tray = doc.createElement("div");
  tray.setAttribute("class", newAnchor ? "composer-context-usage-tray-slot" : "ui-context-usage-tray extra");
  if (newAnchor) {
    const header = doc.createElement("div");
    header.textContent = "Context Usage";
    tray.appendChild(header);
  }
  const row = doc.createElement("div");
  row.setAttribute("class", "row");
  const pct = doc.createElement("div");
  pct.textContent = percentText;
  const tok = doc.createElement("div");
  tok.textContent = tokensText;
  row.appendChild(pct);
  row.appendChild(tok);
  tray.appendChild(row);
  // §69s-v4: optional "Summarized conversation" category row for the
  // summarization-event detector test. Mirrors Cursor's real popover
  // category shape: <div><span>Summarized conversation</span><span>913</span></div>
  let summarizedRow = null;
  let summarizedCell = null;
  if (typeof summarizedTokens === "number") {
    summarizedRow = doc.createElement("div");
    const labelCell = doc.createElement("span");
    labelCell.textContent = "Summarized conversation";
    summarizedCell = doc.createElement("span");
    summarizedCell.textContent = formatBucket(summarizedTokens);
    summarizedRow.appendChild(labelCell);
    summarizedRow.appendChild(summarizedCell);
    tray.appendChild(summarizedRow);
  }
  doc.body.appendChild(tray);
  return { tray, row, pct, tok, summarizedRow, summarizedCell };
}

function formatBucket(n) {
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "K";
  return String(n);
}

// Build a composer model-picker scaffold so detectModelLabel() can read
// the selected model. Shape:
//   <div class="composer-form"><div class="composer-input-blur-wrapper"/>
//    <button>Opus 4.7 Max</button></div>
function buildComposer(doc, modelLabel) {
  const form = doc.createElement("div");
  form.setAttribute("class", "composer-form");
  const wrap = doc.createElement("div");
  wrap.setAttribute("class", "composer-input-blur-wrapper");
  const btn = doc.createElement("button");
  btn.textContent = modelLabel;
  form.appendChild(wrap);
  form.appendChild(btn);
  doc.body.appendChild(form);
  return { form, wrap, btn };
}

// Run the IIFE in a vm Context with a synthetic window/document. The IIFE
// polls /control via fetch; our fetch stub returns the provided payload.
import vm from "node:vm";

async function runIIFEWith(controlPayload, { modelLabel, popover }) {
  const doc = makeDoc();
  const win = {
    document: doc,
    fetch: () => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(controlPayload),
    }),
    setInterval: () => 0,
    setTimeout: (fn) => { if (typeof fn === "function") fn(); return 0; },
    requestAnimationFrame: (fn) => { if (typeof fn === "function") fn(); return 0; },
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    __flashContextUsageInstalled: undefined,
  };
  // Attach the composer BEFORE running the IIFE (startBodyObserver → attach).
  buildComposer(doc, modelLabel);
  const pop = buildPopover(doc, popover.percentText, popover.tokensText, popover.summarizedTokens, popover.newAnchor === true);
  const ctx = vm.createContext({ ...win, window: win, document: doc, Number, Math, String, RegExp, console, Promise, queueMicrotask });
  vm.runInContext(IIFE_BODY, ctx);
  // The IIFE's tick() kicks `fetch(...).then(...)` — resolution is a
  // microtask. Flush a few rounds so `latest` is populated and the
  // subsequent attach() runs with real data.
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  return { doc, pop, ctx, win };
}

// §69s-v2 2026-11-07 — 5-state tests. One state at a time, same shim.
//
// 3a. STATE 'verified': observed Anthropic data MATCHES Cursor's denom.
{
  const payload = {
    active: "a1",
    accounts: [{
      id: "a1", label: "Blooup", plan: "max 5x",
      anthropicLimits: {
        latest:  { inputTokenLimit: 1_000_000, model: "claude-opus-4-7", seenAt: "2026-11-07T06:00:00Z" },
        byModel: { "claude-opus-4-7": { inputTokenLimit: 1_000_000, model: "claude-opus-4-7", seenAt: "2026-11-07T06:00:00Z" } },
      },
    }],
  };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "16% Full", tokensText: "~160.1K / 1M Tokens" },
  });
  const overlay = pop.row.children[0];
  assert.equal(overlay.__flashCtxRoot, true, "verified: overlay missing");
  assert.equal(overlay.__state, "verified", `state=${overlay.__state}`);
  assert.equal(overlay.__lim, 1_000_000);
  assert.equal(overlay.__cursorClaim, 1_000_000);
  assert.equal(overlay.__used, 160100);
  // §69s-v6: short caption "Anthropic: 1M". Cursor's own "16% Full ~160.1K / 1M Tokens"
  // shows below ours, so we don't echo the % or used tokens here.
  assert.ok(/Anthropic/i.test(overlay.textContent), `verified text wrong: ${overlay.textContent}`);
  assert.ok(/1M/.test(overlay.textContent));
  assert.equal(pop.tok.textContent, "~160.1K / 1M Tokens"); // native preserved
  results.stateVerified = { state: overlay.__state, lim: overlay.__lim, used: overlay.__used, nativePreserved: true };
}

// 3b. STATE 'cursor-max': owner on Opus 4.7 Max, no observed data yet.
// §69s-v3 contract (owner, 2026-11-07 01:27 local: "i don't want a fake
// 1 million input bro, i want it to actually be a million and if that's
// not a fucking option then don't give it to me"):
//   - MUST NOT say "1M input granted" / "Max mode" (that reads confirmed)
//   - MUST say "Cursor claims" + "unverified"
//   - MUST warn about the 300K cap (forum thread 158632)
//   - Dot MUST be amber (unverified trust) even when %used is low
//   - title attribute MUST include the Cursor forum citation
// §69s-v4 (owner, 2026-11-07 02:37 local: "at least I KNOW"):
//   - Under 250K: "known to cap at 300K" (plain, amber)
//   - 250K-280K:  "approaching 300K cap (Xk left)" (red dot)
//   - Over 280K:  "at 300K cap, summarization imminent" (red dot)
// Test uses 100K to hit the plain branch (keeps the §69s-v3 contract).
{
  const payload = { active: "a1", accounts: [{ id: "a1", label: "Blooup", plan: "max" }] };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "10% Full", tokensText: "~100.0K / 1M Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "cursor-max: overlay missing");
  assert.equal(overlay.__state, "cursor-max", `state=${overlay.__state}`);
  assert.equal(overlay.__lim, 1_000_000, `limit should be Cursor's 1M, got ${overlay.__lim}`);
  assert.equal(overlay.__cursorClaim, 1_000_000);
  const txt = overlay.textContent;
  // §69s-v6: short-form copy. "1M unverified" is the base caption; cap
  // warnings only append at ≥250K/280K. No "known to cap" at low usage.
  assert.ok(/1M unverified/i.test(txt),               `v6 wording missing '1M unverified': ${txt}`);
  assert.ok(!/granted/i.test(txt),                    `must NOT say 'granted' (that reads confirmed): ${txt}`);
  assert.ok(!/Max mode/i.test(txt),                   `must NOT say 'Max mode' (that reads confirmed): ${txt}`);
  // The §69s-v1 bug: must NOT show 50% (100K / 200K baseline math).
  assert.ok(!/50% used/.test(txt),                    `cursor-max must not show 200K-baseline math`);
  // v3: dot must be amber (#e9a94c) for unverified, NOT green/red.
  const dot = overlay.children[0];
  assert.ok(/e9a94c/i.test(dot.style.cssText || ""),  `v3 dot must be amber for unverified at low usage, got ${dot.style.cssText}`);
  // title attribute carries the forum citation so hover shows source.
  assert.ok(/158632/.test(overlay.title || ""),       `title missing forum:158632 citation: ${overlay.title}`);
  assert.ok(/deanrie|forum/i.test(overlay.title || ""), `title missing Cursor staff citation`);
  results.stateCursorMax = {
    state: overlay.__state,
    lim: overlay.__lim,
    wordingHonest: true,
    dotIsAmber: /e9a94c/i.test(dot.style.cssText || ""),
    citesForum: /158632/.test(overlay.title || ""),
  };
}

// 3b-v5. STATE 'flash-verified' — behavioral proof via usageObserved.
// §69s-v5 contract: when meta.anthropicLimits.usageObserved.byModel[id]
// .maxTotalInputTokens > 250K, Cursor's 300K cap is proven NOT in force
// for this account (Flash's bridge handled it direct to Anthropic).
// Overlay flips from `cursor-max` to `flash-verified`, GREEN dot,
// caption "Flash verified: direct Anthropic (Xk observed, Y% of 1M)".
{
  const payload = {
    active: "a1",
    accounts: [{
      id: "a1", label: "Blooup", plan: "max 5x",
      anthropicLimits: {
        usageObserved: {
          byModel: {
            "claude-opus-4-7": {
              maxTotalInputTokens: 307687, // The exact value from wire log 2026-11-07T08:58
              maxSampleAt: "2026-11-07T08:58:06.480Z",
              requestId: "req_011CgoHqp9e3m3dp1YoZPRfc",
            },
          },
          lastSampleAt: "2026-11-07T08:58:06.480Z",
        },
      },
    }],
  };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "26% Full", tokensText: "~255K / 1M Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "flash-verified: overlay missing");
  assert.equal(overlay.__state, "flash-verified", `state=${overlay.__state} (expected flash-verified)`);
  assert.equal(overlay.__observedMax, 307687, `observedMax should surface from usageObserved`);
  const txt = overlay.textContent;
  // §69s-v6: short caption "1M real · 307K peak".
  assert.ok(/1M real/i.test(txt), `v6 flash-verified copy missing '1M real': ${txt}`);
  assert.ok(/peak/i.test(txt), `v6 must mention 'peak': ${txt}`);
  assert.ok(/307/.test(txt) || /308K/i.test(txt), `must show observedMax in caption: ${txt}`);
  // Must NOT have the "unverified" wording of cursor-max.
  assert.ok(!/unverified/i.test(txt), `flash-verified must NOT say 'unverified': ${txt}`);
  // v6: caption must be short (prevents the overflow bug that drove the fix)
  assert.ok(txt.length <= 40, `v6 caption must be ≤ 40 chars to prevent popover overflow, got ${txt.length}: ${txt}`);
  // Dot MUST be green (behavioral verification is trusted).
  const dot = overlay.children[0];
  assert.ok(/5aad5a/i.test(dot.style.cssText || ""), `flash-verified dot must be green, got ${dot.style.cssText}`);
  // Title carries the citation path for the owner to audit.
  assert.ok(/claude-desktop\.mjs/i.test(overlay.title || ""), `title must cite bridge source: ${overlay.title}`);
  assert.ok(/8771/.test(overlay.title || ""), `title must cite port: ${overlay.title}`);
  // §69s-v6 overflow-prevention: root must be block-wrappable (not
  // inline-flex + nowrap), else long captions clip to "Fu…" on the
  // right edge of the popover. Caught via the owner's 06:02 screenshot.
  const rootCss = overlay.style.cssText || "";
  assert.ok(/display:flex/.test(rootCss), `v6 root must be display:flex (its own line): ${rootCss}`);
  assert.ok(!/nowrap/.test(rootCss), `v6 root must NOT have nowrap (overflow trap): ${rootCss}`);
  assert.ok(/white-space:normal/.test(rootCss), `v6 root must allow wrap: ${rootCss}`);
  // v6: no inline separator (overlay is standalone, not tied to native text).
  const hasSeparator = overlay.children.some((c) => (c.textContent || "").includes("\u00B7") && c !== overlay.children[0]);
  // The dot or caption may still contain "·" internally; just assert no
  // trailing lone-separator span exists as a child.
  const trailingSep = overlay.children[overlay.children.length - 1];
  assert.ok(!(trailingSep && trailingSep.textContent && trailingSep.textContent.trim() === "\u00B7"), `v6 must not append trailing separator`);
  results.stateFlashVerified = {
    state: overlay.__state,
    observedMax: overlay.__observedMax,
    lim: overlay.__lim,
    dotIsGreen: /5aad5a/i.test(dot.style.cssText || ""),
    noUnverifiedCopy: !/unverified/i.test(txt) && !/known to cap/i.test(txt),
    citesSource: /claude-desktop\.mjs/.test(overlay.title || "") && /8771/.test(overlay.title || ""),
    noOverflowTrap: /display:flex/.test(rootCss) && !/nowrap/.test(rootCss) && /white-space:normal/.test(rootCss),
    captionShort: txt.length <= 40,
  };
}

// 3b-v5b. §74e — every picker label resolves to its own observed row.
// Owner screenshot 2026-11-07 15:57: "Opus 5.5 Max", ~65.2K / 1M, pill said
// "1M unverified" although /control held 883,437 observed tokens for
// claude-opus-5-5 (the hand table stopped at Opus 4.8). Labels below are
// the picker's own; the ids are what claude-accounts records.
{
  const cases = [
    ["Opus 5.5 Max", "claude-opus-5-5", 883437],
    ["Opus 4.7 Max", "claude-opus-4-7", 766193],
    ["Sonnet 5.5 Max", "claude-sonnet-5-5", 300001],
    ["Haiku 5.5 Max", "claude-haiku-5-5", 300002],
    ["Opus 6 Max", "claude-opus-6", 300003],
  ];
  const seen = [];
  for (const [label, id, max] of cases) {
    const payload = {
      active: "a1",
      accounts: [{ id: "a1", anthropicLimits: { usageObserved: { byModel: { [id]: { maxTotalInputTokens: max, maxSampleAt: "2026-11-02T20:52:13.924Z" } } } } }],
    };
    const { pop } = await runIIFEWith(payload, {
      modelLabel: label,
      popover: { percentText: "7% Full", tokensText: "~65.2K / 1M Tokens" },
    });
    const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
    assert.ok(overlay, `${label}: overlay missing`);
    assert.equal(overlay.__state, "flash-verified", `${label} -> state=${overlay.__state}, text=${overlay.textContent}`);
    assert.equal(overlay.__observedMax, max, `${label}: observedMax`);
    assert.ok(!/unverified/i.test(overlay.textContent), `${label}: still says unverified: ${overlay.textContent}`);
    seen.push(`${label} => ${overlay.textContent}`);
  }
  results.stateFlashVerifiedEveryLabel = seen;
}

// 3b-v4a. STATE 'cursor-max' near cap (255K of 1M claim, >= 250K threshold).
// §69s-v4: overlay should warn with "approaching 300K cap (Xk left)",
// dot should flip from amber to red.
{
  const payload = { active: "a1", accounts: [{ id: "a1", label: "Blooup", plan: "max" }] };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "26% Full", tokensText: "~255K / 1M Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "cursor-max near-cap: overlay missing");
  assert.equal(overlay.__state, "cursor-max");
  const txt = overlay.textContent;
  // §69s-v6: short tail "— near 300K cap" (dropped the "(Xk left)" to fit).
  assert.ok(/near 300K cap/i.test(txt), `v6 near-cap wording missing: ${txt}`);
  const dot = overlay.children[0];
  assert.ok(/e36363/i.test(dot.style.cssText || ""), `v4 near-cap dot must be red, got ${dot.style.cssText}`);
  results.stateCursorMaxNearCap = { state: overlay.__state, used: overlay.__used, tailFired: /near 300K cap/i.test(txt), dotIsRed: /e36363/i.test(dot.style.cssText || "") };
}

// 3b-v4b. STATE 'cursor-max' at hard cap (285K, >= 280K threshold).
// §69s-v4: wording should upgrade to "at 300K cap, summarization imminent".
{
  const payload = { active: "a1", accounts: [{ id: "a1", label: "Blooup", plan: "max" }] };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "28% Full", tokensText: "~285K / 1M Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "cursor-max at-cap: overlay missing");
  const txt = overlay.textContent;
  // §69s-v6: short tail "— 300K cap imminent".
  assert.ok(/300K cap imminent/i.test(txt), `v6 at-cap wording missing: ${txt}`);
  const dot = overlay.children[0];
  assert.ok(/e36363/i.test(dot.style.cssText || ""), `v6 at-cap dot must be red, got ${dot.style.cssText}`);
  results.stateCursorMaxAtCap = { state: overlay.__state, used: overlay.__used, atCapFired: /300K cap imminent/i.test(txt) };
}

// 3c. STATE 'mismatch': observed Anthropic contradicts Cursor's claim.
// Anthropic says 200K, Cursor claims 1M. Flash flags it in red.
{
  const payload = {
    active: "a1",
    accounts: [{
      id: "a1",
      anthropicLimits: {
        latest: { inputTokenLimit: 200_000, model: "claude-opus-4-7", seenAt: "2026-11-07T06:00:00Z" },
        byModel: { "claude-opus-4-7": { inputTokenLimit: 200_000, model: "claude-opus-4-7", seenAt: "2026-11-07T06:00:00Z" } },
      },
    }],
  };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "26% Full", tokensText: "~255.2K / 1M Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "mismatch: overlay missing");
  assert.equal(overlay.__state, "mismatch", `state=${overlay.__state}`);
  assert.equal(overlay.__lim, 200_000);
  assert.equal(overlay.__cursorClaim, 1_000_000);
  assert.ok(/Mismatch/i.test(overlay.textContent), `mismatch text wrong: ${overlay.textContent}`);
  assert.ok(/200K/.test(overlay.textContent));
  results.stateMismatch = { state: overlay.__state, observedLim: overlay.__lim, cursorClaim: overlay.__cursorClaim };
}

// 3d. STATE 'baseline': non-Max Claude, Cursor denom is 200K, no observed.
{
  const payload = { active: "a1", accounts: [{ id: "a1", label: "Blooup", plan: "max" }] };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Haiku 5.5", // not Max
    popover: { percentText: "40% Full", tokensText: "~80K / 200K Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "baseline: overlay missing");
  assert.equal(overlay.__state, "baseline", `state=${overlay.__state}`);
  assert.equal(overlay.__lim, 200_000);
  // §69s-v6: baseline shortened to "200K base" (no "input" / "baseline" words).
  assert.ok(/200K base/i.test(overlay.textContent), `baseline text wrong: ${overlay.textContent}`);
  results.stateBaseline = { state: overlay.__state, lim: overlay.__lim };
}

// 3e. STATE 'go': OpenCode-routed model (Pi Flash Max).
{
  const payload = { active: "a1", accounts: [{ id: "a1", label: "Blooup", plan: "max" }] };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Pi Flash Max",
    popover: { percentText: "17% Full", tokensText: "~170.0K / 200K Tokens" },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "go: overlay missing");
  assert.equal(overlay.__state, "go", `state=${overlay.__state}`);
  assert.ok(/switches with model/i.test(overlay.textContent) || /Model-specific/.test(overlay.textContent), `go text wrong: ${overlay.textContent}`);
  assert.equal(pop.tok.textContent, "~170.0K / 200K Tokens"); // native preserved
  results.stateGo = { state: overlay.__state, nativePreserved: true };
}

// 3f. Idempotency — the IIFE's own guard prevents double-install. Running
// the IIFE text twice in the same context must install exactly ONCE.
{
  const payload = {
    active: "a1",
    accounts: [{
      id: "a1",
      anthropicLimits: { latest: { inputTokenLimit: 1_000_000, model: "claude-opus-4-7" }, byModel: { "claude-opus-4-7": { inputTokenLimit: 1_000_000 } } },
    }],
  };
  const doc = makeDoc();
  const win = {
    document: doc,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) }),
    setInterval: () => 0, setTimeout: (fn) => { fn && fn(); return 0; }, requestAnimationFrame: (fn) => { fn && fn(); return 0; },
    MutationObserver: class { observe(){} disconnect(){} },
  };
  buildComposer(doc, "Opus 4.7 Max");
  const pop = buildPopover(doc, "16% Full", "~160.1K / 1M Tokens");
  const ctx = vm.createContext({ ...win, window: win, document: doc, Number, Math, String, RegExp, console, Promise, queueMicrotask });
  vm.runInContext(IIFE_BODY, ctx);
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  vm.runInContext(IIFE_BODY, ctx); // second install attempt (guard stops it)
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  const overlays = pop.row.children.filter((c) => c.__flashCtxRoot === true);
  assert.equal(overlays.length, 1, `idempotency: expected 1 overlay, got ${overlays.length}`);
  results.idempotency = { installedTwice: true, overlaysCount: overlays.length };
}

// 3g. Model switch — change the picker's text from Opus to Sonnet, call
// attach() again (via manual MutationObserver cb). Overlay should switch
// to the observed Sonnet limit without duplicating.
{
  const payload = {
    active: "a1",
    accounts: [{
      id: "a1",
      anthropicLimits: {
        latest: { inputTokenLimit: 200_000, model: "claude-sonnet-5-5" },
        byModel: {
          "claude-opus-4-7": { inputTokenLimit: 1_000_000, model: "claude-opus-4-7" },
          "claude-sonnet-5-5": { inputTokenLimit: 200_000, model: "claude-sonnet-5-5" },
        },
      },
    }],
  };
  const doc = makeDoc();
  let moCb = null;
  const win = {
    document: doc,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) }),
    setInterval: () => 0, setTimeout: (fn) => { fn && fn(); return 0; }, requestAnimationFrame: (fn) => { fn && fn(); return 0; },
    MutationObserver: class { constructor(cb) { moCb = cb; } observe(){} disconnect(){} },
  };
  const composer = buildComposer(doc, "Opus 4.7 Max");
  const pop = buildPopover(doc, "16% Full", "~160.1K / 1M Tokens");
  const ctx = vm.createContext({ ...win, window: win, document: doc, Number, Math, String, RegExp, console, Promise, queueMicrotask });
  vm.runInContext(IIFE_BODY, ctx);
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  // Opus state → verified (observed 1M matches Cursor's 1M denominator).
  const before = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.equal(before.__state, "verified");
  assert.equal(before.__lim, 1_000_000);
  // Switch picker to Sonnet 5.5 AND update the popover's denom to 200K
  // (Cursor's native text would re-render to show Sonnet's smaller window).
  composer.btn.textContent = "Sonnet 5.5";
  pop.tok.textContent = "~80K / 200K Tokens";
  // Trigger a re-attach (what Cursor's own re-render would do).
  if (moCb) moCb();
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  const overlays = pop.row.children.filter((c) => c.__flashCtxRoot === true);
  assert.equal(overlays.length, 1, "after model switch: should still be 1 overlay");
  assert.equal(overlays[0].__state, "verified", `after switch state=${overlays[0].__state}`);
  assert.equal(overlays[0].__lim, 200_000, "after model switch: limit should drop to Sonnet 200K");
  assert.equal(overlays[0].__src, "observed:claude-sonnet-5-5");
  assert.equal(overlays[0].__cursorClaim, 200_000);
  results.modelSwitch = { overlaysAfterSwitch: 1, lim: 200_000, src: "observed:claude-sonnet-5-5", state: "verified" };
}

// 3h. §69s-v4 summarization DETECTOR — build a popover with a
// Summarized bucket of 913 tokens, run attach once (seeds
// lastSummarized=913), then mutate the cell to 1800 and re-run attach.
// Overlay row should gain a "⚠ Just summarized (913 → 1.8K)" badge.
{
  const payload = { active: "a1", accounts: [{ id: "a1", label: "Blooup" }] };
  const doc = makeDoc();
  const composer = buildComposer(doc, "Opus 4.7 Max");
  const pop = buildPopover(doc, "26% Full", "~255K / 1M Tokens", 913);
  const win = {
    document: doc,
    fetch: () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) }),
    setInterval: () => 0, setTimeout: (fn) => { fn && fn(); return 0; }, requestAnimationFrame: (fn) => { fn && fn(); return 0; },
    MutationObserver: class { constructor() {} observe() {} disconnect() {} },
    __flashContextUsageInstalled: undefined,
    __flashCtxTestEnabled: true,
  };
  const ctx = vm.createContext({ ...win, window: win, document: doc, Number, Math, String, RegExp, console, Promise, queueMicrotask, Date });
  vm.runInContext(IIFE_BODY, ctx);
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  // No badge yet — first attach only SEEDS lastSummarized.
  let badge = pop.row.children.find((c) => /Just summarized/.test(c.textContent || ""));
  assert.ok(!badge, `badge must NOT fire on first attach, got: ${badge?.textContent}`);
  // Grow the bucket (Cursor just summarized) and tick attach again via
  // the test seam exposed when __flashCtxTestEnabled === true.
  pop.summarizedCell.textContent = "1.8K";
  vm.runInContext("window.__flashCtxTest.attach();", ctx);
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
  badge = pop.row.children.find((c) => /Just summarized/.test(c.textContent || ""));
  assert.ok(badge, `badge missing after bucket growth; row children: ${pop.row.children.map(c => c.textContent).join(" | ")}`);
  assert.ok(/913/.test(badge.textContent), `badge must show prior value: ${badge.textContent}`);
  assert.ok(/1\.8K|1800/.test(badge.textContent), `badge must show new value: ${badge.textContent}`);
  assert.ok(/⚠|\u26A0/.test(badge.textContent), `badge must carry warning icon: ${badge.textContent}`);
  results.summarizationDetector = {
    firstAttachSilent: true,
    badgeFiredOnGrowth: true,
    badgeShowsPrevAndNext: true,
  };
}

// 3i. §130 2026-11-13 — Cursor 3.30.8 removed `.ui-context-usage-tray`.
// The popover now mounts inside `.composer-context-usage-tray-slot`.
// This fixture has ONLY the new slot, so the old selector must fail and
// the new one must find the same percent/token row.
{
  const payload = {
    active: "a1",
    accounts: [{
      id: "a1",
      anthropicLimits: { latest: { inputTokenLimit: 1_000_000, model: "claude-opus-4-7" }, byModel: { "claude-opus-4-7": { inputTokenLimit: 1_000_000 } } },
    }],
  };
  const { pop } = await runIIFEWith(payload, {
    modelLabel: "Opus 4.7 Max",
    popover: { percentText: "16% Full", tokensText: "~160.1K / 1M Tokens", newAnchor: true },
  });
  const overlay = pop.row.children.find((c) => c.__flashCtxRoot === true);
  assert.ok(overlay, "3.30.8 new slot anchor: overlay missing");
  assert.equal(overlay.__state, "verified", `3.30.8 slot state=${overlay.__state}`);
  assert.equal(overlay.__lim, 1_000_000);
  assert.equal(pop.tok.textContent, "~160.1K / 1M Tokens");
  results.newSlotAnchor = { found: true, state: overlay.__state, lim: overlay.__lim, nativePreserved: true };
}

// -------------------------------------------------------------------------
// Report
// -------------------------------------------------------------------------
process.stdout.write(JSON.stringify(results, null, 2) + "\n");
