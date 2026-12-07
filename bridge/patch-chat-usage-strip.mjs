#!/usr/bin/env node
/**
 * §69l 2026-11-06 — HIJACK Cursor's native usage footer span and append
 * Flash numbers to its text, so the owner sees Session/Week percentages
 * inside the SAME "Cursor Models: 0% used · Other Models: 0% used" line
 * Cursor already renders. No parallel strip, no lookalike sibling.
 *
 * Prior iterations (§69i, §69k) built a Flash-styled sibling above the
 * composer. §69k mirrored Cursor's native typography; §69l removes the
 * sibling entirely and paints into Cursor's own span.
 *
 * ORIGINAL BRIEF (§69i 2026-11-05) — kept for context —
 * build a live Flash usage display directly above Cursor's composer input,
 * so the owner never alt-tabs to Claude Desktop or opens the palette to
 * read a percent.
 *
 * Owner, 2026-11-05 21:47 local:
 *   > Couldn't there be a better way to access the controls? […] I don't
 *   > want to keep having my claude desktop app open just to look at my
 *   > usage since it's more convenient to alt+tab then to do all that.
 * Owner, 2026-11-05 23:05 local, after shipping A+E: "You stopped".
 *
 * How this fits with A + E (§69h):
 *   A = live numbers on the status-bar pill
 *   E = Claude-Desktop-style tooltip on pill hover
 *   H = this patch: an ambient strip next to where the owner's eyes already
 *       live when they care about limits — the chat input.
 *
 * Approach
 * --------
 * `workbench.desktop.main.js` builds the composer DOM through a template
 * factory. Scanning the install for anchor candidates
 * (`bridge/_scan_chat_anchor.mjs`), the string
 *
 *     "<div><div class=composer-input-blur-wrapper>"
 *
 * appears exactly once in the file. That template is the outer wrapper
 * around the composer. We add a sibling before the blur wrapper:
 *
 *     "<div><div class=flash-usage-slot></div><div class=composer-input-blur-wrapper>"
 *
 * so each composer renders a `.flash-usage-slot` div above itself. Then at
 * the end of the file we append a one-shot IIFE marked
 * `/* flash-usage-strip *\/` that installs a `<style>` and two intervals.
 * A 15 s interval polls `http://127.0.0.1:8771/control`; a 2 s interval
 * repaints every slot (new composers render all the time, so a MutationObserver
 * would also work, but polling the DOM every 2 s is simpler and cheap).
 *
 * The IIFE uses document.createElement + textContent only. `innerHTML` is
 * blocked by Cursor's workbench CSP `require-trusted-types-for 'script'`
 * unless we register a TrustedTypes policy in `trusted-types` — we deliberately
 * do not, because it would mean patching a second file (`workbench.html`).
 *
 * Why not update product.json checksums
 * -------------------------------------
 * `checksums['vs/workbench/workbench.desktop.main.js']` exists but this
 * install's live file already mismatches that hash (something else on the
 * owner's machine has touched workbench before, and Cursor runs fine).
 * `product.json.checksumFailMoreInfoUrl` is undefined, so Cursor only logs
 * a corruption line to its devtools console — there is no user-visible
 * warning. Leaving product.json alone keeps `--revert` surgical: restoring
 * the .bak file is enough.
 *
 * Why not inject into cursor-agent-exec instead
 * ---------------------------------------------
 * The composer DOM lives in the workbench renderer, not in the agent-exec
 * extension. That is also why a VS Code extension cannot reach it with the
 * public API: the extension host is a separate process. Patching the
 * workbench bundle is the only path.
 *
 * Cursor updates
 * --------------
 * This turn only ships the patcher. The Flash extension runs it silently
 * at `activate()` so the strip comes back after any Cursor update → next
 * window restart. A dedicated fs.watch loop on the workbench directory is
 * a follow-up (mirrors §67b's `skill-cap-watcher.mjs` pattern).
 *
 * Rules obeyed
 * ------------
 *  - "Do not taskkill Cursor" (owner, §52): the patcher never calls
 *    taskkill. If Windows denies the write, it reports the live Cursor
 *    PIDs and exits with code 1, same as `patch-skill-desc-cap.mjs`.
 *  - "Prove before reporting" (owner, 2026-11-05): every state here is
 *    explicit — `patched` / `unpatched` / `unknown` / `mixed` — and the
 *    proof in `_proof_chat_usage_patch.mjs` exercises all four plus revert.
 *  - "No agent dumps in project cwd": the backup lives beside the patched
 *    file, inside the Cursor install tree. The scan helper is gitignored
 *    scratch (not written here).
 *
 * Usage
 * -----
 *   node bridge/patch-chat-usage-strip.mjs            # dry-run report
 *   node bridge/patch-chat-usage-strip.mjs --apply    # patch the live workbench bundle
 *   node bridge/patch-chat-usage-strip.mjs --revert   # restore from backup
 *   node bridge/patch-chat-usage-strip.mjs --json     # one JSON row; combine with --apply/--revert
 *   node bridge/patch-chat-usage-strip.mjs --target <path>   # test override (used by the proof)
 *
 * Exit codes: 0 ok, 1 Cursor-locked file, 2 anchor missing / mixed, 3 revert
 * without backup, 64 bad arguments.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { recordPatch } from "./patch-state.mjs";
import {
  cursorProcesses,
  emit,
  fileInfo,
  hasIifeLine,
  parsePatchArgs,
  readTarget,
  rebaseBackup,
  removeIifeLines,
  writeFailure,
} from "./cursor-patch-lib.mjs";

const DEFAULT_TARGET = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "Cursor",
  "resources",
  "app",
  "out",
  "vs",
  "workbench",
  "workbench.desktop.main.js",
);

// Cursor 3.30's agent/glass window loads a separate workbench bundle. The
// IDE patch above never reaches it, so the agent usage card stays native.
const DEFAULT_GLASS_TARGET = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "Cursor",
  "resources",
  "app",
  "out",
  "vs",
  "workbench",
  "workbench.glass.main.js",
);

// §69l 2026-11-06 — anchor is now a presence check only. The IIFE no longer
// attaches to the composer wrapper; it hijacks Cursor's native usage footer
// span (see IIFE_BODY block comment). The composer wrapper class is still
// a useful sentinel that "this is a Cursor workbench bundle with a chat
// composer in it" — if the class vanishes, Cursor has changed its chat UI
// enough that the hijack selectors probably also need re-scanning, so we
// refuse to patch.
const ANCHOR_CLASS = "composer-input-blur-wrapper";

// Marker on the appended IIFE (one line). §74d: the marker carries a
// fingerprint of the IIFE body (set below, once IIFE_BODY exists). The old
// fixed ";/*flash-usage-strip*/" meant any change to the strip answered
// "noop-already-patched" on every patched install, so fixes never reached the
// bundle. Any strip marker with another fingerprint (or none) is "stale" and
// --apply replaces exactly that line; --revert removes it.
const ANY_STRIP_MARKER_RE = /;\/\*flash-usage-strip(?:-v[0-9a-f]{8})?\*\//;

// The IIFE injected at the end of the bundle. Keep it on one line (no
// newlines) so the appended text is a single statement and cannot be broken
// by an earlier non-terminated expression. All DOM writes go through
// createElement / textContent / appendChild — innerHTML is blocked by
// Cursor's workbench CSP (`require-trusted-types-for 'script'`).
// §69l 2026-11-06 — owner feedback on §69k:
//   > No you misunderstood me, I didn't say copy it, i said USE IT.
//   > Find it and use it/hijack it bruh.
//
// §69k copied Cursor's native footer style into a parallel sibling above
// the composer. Owner wants the ONE real footer — the native
//   "Cursor Models: 0% used · Other Models: 0% used"
// — enriched with Flash numbers, not a lookalike next to it.
//
// The native footer is built by template `$F_` in workbench.desktop.main.js
// (~offset 31611185):
//
//   <div>                              ← outer, Solid tracked
//     <span class="transition-colors   ← outer flex row
//                  duration-100
//                  hover:text-[var(--cursor-text-primary)]"
//           style="display:inline-flex; gap:6px; ...">
//       <span class="cursor-icon ui-icon" aria-hidden>…</span>
//       <span>Cursor Models: X% used · Other Models: Y% used</span>  ← W
//       <span aria-hidden>›</span>
//     </span>
//   </div>
//
// W's textContent is driven by Solid's `ae(W, () => M()??_())`.
//
// Hijack: a MutationObserver watches W. Whenever Solid writes, our handler
// REPLACES W's children (not appends) with a Flash-owned root span that
// renders a native-styled line:
//
//     [●] Session 19%   ·   [●] Week 3%
//
// The leading dot is a 6 px rounded square colored by percent — same
// vocabulary as Cursor's own Context Usage panel (owner, 2026-11-06
// 00:28 local: *"make it look good like something you'd expect from
// cursor and a native like design like that context usage"*).
//
// §69m change vs §69l
// -------------------
// §69l appended a Flash segment after the native "Cursor Models: 0% used
// · Other Models: 0% used" text. The owner called that out
// (2026-11-06 00:28): *"can you not 'append' it but rather change what's
// there"*. §69m clears W's children and installs our own root. The
// native filler text for a Claude-only account (which is literally
// "0% / 0%") is gone; its slot carries Flash's live numbers in the
// same font Cursor was already using.
//
// Loop guard: our root span is flagged `__flashUsageRoot` and carries
// `__state` / `__sess` / `__wk` keys. If W.firstChild is already our
// flagged root with matching keys, paintInto returns false without a
// DOM write — the observer's own mutation does not re-trigger an infinite
// paint.
//
// Why Solid-safe: Solid's `ae(W, ...)` reconciles its reactive range on
// each signal change. It will overwrite us then — and MutationObserver
// re-replaces us on the next microtask with the current `latest`. On
// idle, there's no write, and the observer settles.
//
// CSS: we write ONLY inline styles (CSP: `require-trusted-types-for
// 'script'` does not touch element.style). Fonts, colors, letter-spacing
// all INHERIT from the native outer <span> ancestors — same font Cursor
// is already using.
//
// Fallback: if the native footer is not mounted (account whose plan
// telemetry Cursor does not render), we do nothing. The §69h status-bar
// pill is the fallback display. Adding a lookalike sibling here is the
// exact §69k mistake the owner rejected.
const IIFE_BODY =
  "(function(){" +
  "if (window.__flashUsageInstalled) return; window.__flashUsageInstalled = true;" +
  "var latest = null;" +
  "var lastHotPosted = null;" +
  // §69n 2026-11-06 — provider detection from the composer model picker.
  //
  // Owner: *"if I change a model that's opencode for example, it will hot
  // update to that provider limits"*. The composer surfaces a model
  // button (e.g. "Opus 4.7 Max", "Qwen Coder", "Deepseek v3"). We walk up
  // from the composer blur wrapper, scan `button | [role=button]` with
  // short text content, and pattern-match the label. Go regex is tested
  // first so a Qwen button cannot be shadowed by a stray "Claude Code"
  // caption somewhere else in the ancestor tree.
  //
  // Mapping — rationale per token:
  //   Claude:  opus | sonnet | haiku | claude  (all Claude family names)
  //   Go:      qwen | deepseek | gpt | grok | kimi | glm | llama |
  //            mistral | gemini | minimax | yi | cohere | nova | phi |
  //            flash | pi flash (anything Cursor exposes via the OpenCode
  //            Go gateway — including the "the engine Flash Max" label the Flash
  //            bridge itself installs into the model picker)
  // Default: claude. The Claude ratecap is the one that matters for the
  // 5h / weekly limits Flash exists to manage; if we can't tell, show it.
  // §69n-fix 2026-11-06: owner changed picker to "the engine Flash Max" and the
  // footer still painted Claude's 5% number. The old regex had neither
  // 'flash' nor 'pi' so detectProvider() returned null → paint used
  // claude-branch pickPair. Added \\bflash\\b (also matches 'the engine Flash')
  // and \\bpi\\s*flash\\b for the two-word variant some pickers show.
  "var RE_GO = /qwen|deepseek|\\bgpt\\b|grok|kimi|glm|llama|mistral|gemini|minimax|\\byi\\b|cohere|nova|\\bphi\\b|\\bflash\\b|\\bpi\\s*flash\\b/i;" +
  "var RE_CLAUDE = /opus|sonnet|haiku|claude/i;" +
  "function providerOf(label){" +
    "var s = String(label || '');" +
    "if (RE_GO.test(s)) return 'go';" +
    "if (RE_CLAUDE.test(s)) return 'claude';" +
    "return null;" +
  "}" +
  "function detectProvider(){" +
    "var wrap = document.querySelector('.composer-input-blur-wrapper');" +
    "if (!wrap) return null;" +
    "var scope = wrap;" +
    // Walk up to a reasonable scope. The chat form is rarely more than
    // 6-8 ancestor hops above the composer wrapper. Cap the walk so we
    // never scan the whole workbench looking for a model button.
    "for (var depth = 0; depth < 10 && scope && scope !== document.body; depth++) {" +
      "var btns = scope.querySelectorAll ? scope.querySelectorAll('button, [role=\"button\"]') : [];" +
      "for (var i = 0; i < btns.length; i++) {" +
        "var t = (btns[i].textContent || '').trim();" +
        "if (!t || t.length > 40) continue;" +
        "var p = providerOf(t);" +
        "if (p) return p;" +
      "}" +
      "scope = scope.parentNode;" +
    "}" +
    "return null;" +
  "}" +
  // Branches on provider; returns {s, w} — session and week percentages.
  //   claude → d.accounts, pick by d.active then first
  //   go     → d.go, pick by .selected flag then first enabled
  // Falls back to claude when provider is 'go' but there are no go
  // accounts (user has not set up an OpenCode key yet).
  "function pickPair(d, provider){" +
    "if (provider === 'go') {" +
      "var gos = d && d.go ? d.go : [];" +
      "if (gos.length) {" +
        "var g = null; for (var i=0;i<gos.length;i++){ if(gos[i].selected && gos[i].enabled !== false){ g=gos[i]; break; } }" +
        "if (!g) { for (var j=0;j<gos.length;j++){ if(gos[j].enabled !== false){ g=gos[j]; break; } } }" +
        "if (!g) g = gos[0];" +
        "var gu = (g && g.usage) || {};" +
        "var gs = (typeof gu.fiveHour==='number') ? gu.fiveHour : ((typeof gu.rolling==='number') ? gu.rolling : null);" +
        "var gw = (typeof gu.week==='number') ? gu.week : null;" +
        "return {s: gs, w: gw, p: 'go'};" +
      "}" +
      /* fall through to claude */
    "}" +
    "var accts = d && d.accounts ? d.accounts : [];" +
    "if (!accts.length) return null;" +
    "var a = null; for (var i=0;i<accts.length;i++){ if(accts[i].id===d.active){a=accts[i];break;} }" +
    "if (!a) a = accts[0];" +
    // §86: a Console API key has a bill, not a session/week window: the strip
    // shows what it cost today and this month ("API · $0.37 today · $4.10 mo").
    "if (a && a.kind === 'api') { var sp = a.spend || {}; return {s: null, w: null, p: 'claude', api: true, usdToday: sp.usdToday, usdMonth: sp.usdMonth}; }" +
    "var u = (a && a.usage) || {};" +
    "var sess = (typeof u.fiveHour==='number') ? u.fiveHour : ((typeof u.rolling==='number') ? u.rolling : null);" +
    "var wk = (typeof u.week==='number') ? u.week : null;" +
    "return {s: sess, w: wk, p: 'claude'};" +
  "}" +
  "function fmtUsd(v){ var n = Number(v); if (!isFinite(n)) return '\\u2013'; if (n >= 0.01 || n === 0) return '$' + n.toFixed(2); return '$' + n.toFixed(4); }" +
  // Fire-and-forget: tell the control server which provider is hot, so
  // the pill in the extension host can mirror the chat's live model.
  "function postHot(provider){" +
    "if (!provider || provider === lastHotPosted) return;" +
    "lastHotPosted = provider;" +
    "try {" +
      "fetch('http://127.0.0.1:8771/control/hot', {" +
        "method: 'POST'," +
        "headers: {'content-type':'application/json'}," +
        "body: JSON.stringify({provider: provider})," +
        "cache: 'no-store'" +
      "}).catch(function(){ lastHotPosted = null; });" +
    "} catch(e) { lastHotPosted = null; }" +
  "}" +
  "function fmtPct(p){ return p==null ? '\\u2013' : (Math.round(p) + '%'); }" +
  // Color ramp — same vocabulary as Cursor's Context Usage panel (small
  // category squares). Green under 70, amber 70-90, red above 90. The
  // "unknown" state uses the tertiary text color so it reads as "n/a".
  "function dotColor(p){" +
    "if (p == null) return 'var(--cursor-text-tertiary, var(--vscode-descriptionForeground))';" +
    "if (p > 90) return '#e36363';" +
    "if (p > 70) return '#e9a94c';" +
    "return '#5aad5a';" +
  "}" +
  // Tiny 6 px rounded square. Context-Usage-panel idiom. Vertically
  // centered via translateY so it rides the x-height of the surrounding
  // inherited font — no line-height inflation (what the ⚡ emoji caused).
  "function makeDot(color){" +
    "var d = document.createElement('span');" +
    "d.style.cssText = 'display:inline-block;width:6px;height:6px;border-radius:2px;background:'+color+';margin-right:6px;transform:translateY(-1px);';" +
    "return d;" +
  "}" +
  // One "<dot> <Label> <N>%" segment. Label and value share the inherited
  // font (same family, weight, size as the native 'Cursor Models:' text
  // that used to live in W).
  "function makeSeg(label, pct){" +
    "var seg = document.createElement('span');" +
    "seg.style.cssText = 'white-space:nowrap;';" +
    "seg.appendChild(makeDot(dotColor(pct)));" +
    "var lbl = document.createElement('span');" +
    "lbl.textContent = label + ' ';" +
    "lbl.style.cssText = 'opacity:.85;';" +
    "seg.appendChild(lbl);" +
    "var val = document.createElement('span');" +
    "val.textContent = fmtPct(pct);" +
    // Stronger than the label — mirrors native 'X% used' emphasis.
    "val.style.cssText = 'font-variant-numeric:tabular-nums;';" +
    "seg.appendChild(val);" +
    "return seg;" +
  "}" +
  "function makeSep(){" +
    "var s = document.createElement('span');" +
    "s.textContent = ' \\u00B7 ';" +
    "s.style.cssText = 'opacity:.45;margin:0 4px;';" +
    "return s;" +
  "}" +
  // Resolve the native W span (innermost text span of Cursor's own usage
  // footer). Returns null if the footer is not mounted.
  "function findNativeW(){" +
    "var outers = document.querySelectorAll('span.transition-colors.duration-100');" +
    "for (var i=0; i<outers.length; i++){" +
      "var o = outers[i];" +
      // Class-signature check — the native template uses the exact Tailwind
      // hover class `hover:text-[var(--cursor-text-primary)]`.
      "var cn = (o.getAttribute && o.getAttribute('class')) || '';" +
      "if (cn.indexOf('hover:text-[var(--cursor-text-primary)]') < 0) continue;" +
      // W is the only non-aria-hidden child-span without the cursor-icon class
      // whose text contains '% used'.
      "for (var j=0; j<o.children.length; j++){" +
        "var c = o.children[j];" +
        "if (c.tagName !== 'SPAN') continue;" +
        "if (c.getAttribute && c.getAttribute('aria-hidden')) continue;" +
        "if (c.classList && c.classList.contains('cursor-icon')) continue;" +
        "var t = c.textContent || '';" +
        "if (t.indexOf('% used') < 0) continue;" +
        "return c;" +
      "}" +
    "}" +
    "return null;" +
  "}" +
  // REPLACE W's content with Flash's rendering. Not append — the owner
  // wants the one existing line to CHANGE to show Flash numbers, not grow
  // a new segment next to the native "Cursor Models: 0% used · Other
  // Models: 0% used" (which, for a Claude-only account, is just filler).
  //
  // Loop guard: our root span is tagged with FLAG and carries __sess +
  // __wk + __state (waiting / no-accounts / data). If W.firstChild is
  // already our tagged span AND the keys match current state, return
  // false — observer's resulting mutation does NOT trigger another write.
  // §69o 2026-11-06 — provider HINT. Owner: *"is there any way to add a
  // 'hint' to what the active limit is so a user would know why it's
  // changing"*. Lead the strip with the provider label ("Claude" or
  // "OpenCode") so a flip from Claude 3% to OpenCode 17% is obvious at a
  // glance — the number changed because the account that's about to get
  // billed changed. Separator before the first ● so the shape stays:
  //    OpenCode  ·  ● Session 2%  ·  ● Week 17%
  // Label uses the same inherited font with .85 opacity — not a badge, a
  // caption. The dots still carry the warn/crit color; the label itself
  // is neutral.
  "function providerLabel(p){ return p === 'go' ? 'OpenCode' : 'Claude'; }" +
  "function makeProviderTag(p){" +
    "var t = document.createElement('span');" +
    "t.textContent = providerLabel(p);" +
    "t.style.cssText = 'opacity:.85;font-weight:500;';" +
    "return t;" +
  "}" +
  "var FLAG = '__flashUsageRoot';" +
  "function buildRoot(state, sess, wk, provider, api){" +
    "var root = document.createElement('span');" +
    "root[FLAG] = true;" +
    "root.__state = state;" +
    "root.__sess = sess;" +
    "root.__wk = wk;" +
    "root.__provider = provider;" +
    // cursor:pointer and a title so hover reads as "this opens Flash
    // controls" instead of inheriting the native footer's "opens Cursor
    // settings" affordance. The actual intercept lives at the document
    // level (installFlashClickIntercept, see below) — it's the only place
    // that reliably fires BEFORE Cursor's native handler regardless of
    // whether the native handler is on the outer span, a document-level
    // delegator, or bound to mousedown/pointerdown. The root-level listener
    // §69o first shipped only beat ancestor handlers bound to 'click' in
    // bubble phase; the owner's screenshot proved Cursor's actual handler
    // slips through that (either capture-phase on an ancestor OR a
    // mousedown binding — both fire before our bubble intercept).
    "root.style.cssText = 'display:inline-flex;align-items:center;white-space:nowrap;cursor:pointer;';" +
    "root.title = 'Open Flash controls';" +
    "if (state === 'waiting') {" +
      "var w = document.createElement('span');" +
      "w.textContent = 'Flash \\u2014 waiting for control server\\u2026';" +
      "w.style.cssText = 'opacity:.7;';" +
      "root.appendChild(w);" +
      "return root;" +
    "}" +
    "if (state === 'none') {" +
      "var n = document.createElement('span');" +
      "n.textContent = 'Flash \\u2014 no enabled accounts';" +
      "n.style.cssText = 'opacity:.7;';" +
      "root.appendChild(n);" +
      "return root;" +
    "}" +
    // §86: the Console key's line: "Claude API · $0.37 today · $4.10 this month"
    "if (state === 'api') {" +
      "var t = document.createElement('span'); t.textContent = 'Claude API'; t.style.cssText = 'opacity:.85;font-weight:500;'; root.appendChild(t);" +
      "root.appendChild(makeSep());" +
      "var d1 = document.createElement('span'); d1.textContent = fmtUsd(api && api.usdToday) + ' today'; d1.style.cssText = 'font-variant-numeric:tabular-nums;'; root.appendChild(d1);" +
      "root.appendChild(makeSep());" +
      "var d2 = document.createElement('span'); d2.textContent = fmtUsd(api && api.usdMonth) + ' this month'; d2.style.cssText = 'font-variant-numeric:tabular-nums;'; root.appendChild(d2);" +
      "return root;" +
    "}" +
    "root.appendChild(makeProviderTag(provider));" +
    "root.appendChild(makeSep());" +
    "root.appendChild(makeSeg('Session', sess));" +
    "root.appendChild(makeSep());" +
    "root.appendChild(makeSeg('Week', wk));" +
    "return root;" +
  "}" +
  // §69o-fix 2026-11-06: owner reported clicking the strip still opened
  // Cursor settings. The root-level capture listener from the first ship
  // only beat ancestor handlers bound to 'click' in the BUBBLE phase. The
  // native Cursor handler is ahead of us on at least one of these axes:
  //   - bound to mousedown/pointerdown (fires before click entirely),
  //   - bound in capture phase on an ancestor (fires before root's
  //     capture, since capture descends from document DOWN to the target),
  //   - or delegated at the document level (fires at document capture
  //     before any descendant listener).
  // Fix: install ONE document-level capture listener per renderer, gated
  // on `isInsideFlashRoot(e.target)`, on all three event types. Use
  // stopImmediatePropagation so no other document-capture listener in the
  // same pass (Cursor's delegator, if it has one) gets to run AFTER us.
  // Idempotent via window.__flashUsageClickIntercept so a re-apply or a
  // Solid re-render never double-binds.
  "function isInsideFlashRoot(target){" +
    "var el = target;" +
    "var depth = 0;" +
    // 20 is a generous cap — our root only nests 3 deep (root > seg > dot).
    "while (el && depth++ < 20) {" +
      "if (el[FLAG] === true) return true;" +
      "el = el.parentNode;" +
    "}" +
    "return false;" +
  "}" +
  "var lastFlashOpenAt = 0;" +
  // Shared stop for mousedown/pointerdown (we don't want to re-POST on
  // every pointer event; the 'click' handler owns the POST).
  "function stopFlashNativeNav(e){" +
    "if (!isInsideFlashRoot(e.target)) return;" +
    "try { e.stopImmediatePropagation(); } catch(_) {}" +
    "try { e.stopPropagation(); } catch(_) {}" +
    "try { e.preventDefault(); } catch(_) {}" +
  "}" +
  // §69o-fix2 2026-11-06: owner reported the click now does *nothing*
  // (the native nav IS blocked — that's progress — but Flash controls
  // doesn't open). The server-bridge path requires both:
  //   (a) a control server with the §69o /control/open endpoint, AND
  //   (b) an extension host running the §69o startOpenPollLoop.
  // If either is stale (owner didn't `flash.ps1 restart-slot`, didn't
  // reload the window, or the extension deactivated/reactivated once),
  // the fetch silently fails and nothing happens.
  //
  // Simpler, race-free path: the Flash status-bar pill is already a
  // clickable DOM element with `item.command = "flash.controls"`. We
  // find it in the same renderer and dispatch a synthetic click — VS
  // Code's status-bar service executes the command directly, no server
  // round-trip, no polling, no restart required. The server POST stays
  // as a belt-and-braces fallback for a future Cursor build that renames
  // the status-bar class signature out from under us.
  //
  // Finding the pill:
  //   - Status bar items carry a class matching /status(-)?bar-item/ in
  //     every VS Code/Cursor build since 2020.
  //   - The Flash pill's icon is codicon-zap (set via `$(zap) ...` on
  //     StatusBarItem.text) — no other Cursor built-in uses the zap
  //     glyph in the status bar.
  //   - Belt: text begins with "Flash" (when Flash is off or usage is
  //     still loading) OR matches the "N% · Mw" number format.
  "function findFlashPill(){" +
    "var items = document.querySelectorAll('[class*=\"statusbar-item\"], [class*=\"status-bar-item\"]');" +
    "for (var i = 0; i < items.length; i++) {" +
      "var el = items[i];" +
      "if (!el.querySelector) continue;" +
      "var zap = el.querySelector('.codicon-zap');" +
      "if (!zap) continue;" +
      // Prefer clicking the inner [role=button] (the <a> that owns the
      // StatusBarItem click handler). Fall back to the item itself.
      "return el.querySelector('[role=\"button\"]') || el;" +
    "}" +
    "return null;" +
  "}" +
  // Synthetic click sequence — pointerdown + mousedown + pointerup +
  // mouseup + click. VS Code's status-bar service listens for click, but
  // some wrapper libs (and some framework versions) key off mousedown.
  // Sending the full pair matches a real mouse click and keeps us
  // forward-compatible. { bubbles:true, cancelable:true, button:0 } is
  // the shape MouseEvent expects for a left-click simulation.
  "function clickFlashPill(){" +
    "var btn = findFlashPill();" +
    "if (!btn) return false;" +
    "var types = ['pointerdown','mousedown','pointerup','mouseup','click'];" +
    "for (var i = 0; i < types.length; i++) {" +
      "try {" +
        "var Ctor = (types[i].indexOf('pointer') === 0 && typeof PointerEvent === 'function') ? PointerEvent : MouseEvent;" +
        "var ev = new Ctor(types[i], {bubbles:true, cancelable:true, view:window, button:0});" +
        "btn.dispatchEvent(ev);" +
      "} catch(_) {}" +
    "}" +
    "return true;" +
  "}" +
  // openFlashControls = stop + open. Kept as a named function so the
  // proof can extract it by name and exercise it with a stub event.
  // Order of attempts:
  //   1. Click the Flash pill in the DOM — in-process, no restart, no
  //      race. Works whenever the Flash extension is loaded (always).
  //   2. If the pill isn't on the status bar for some reason, fall back
  //      to the §69o server bridge (POST → long-poll → executeCommand).
  "function openFlashControls(e){" +
    "if (!isInsideFlashRoot(e.target)) return;" +
    "try { e.stopImmediatePropagation(); } catch(_) {}" +
    "try { e.stopPropagation(); } catch(_) {}" +
    "try { e.preventDefault(); } catch(_) {}" +
    // 400 ms debounce — a single click dispatches pointerdown/mousedown/
    // click; only click should open Flash, but a wrapping synthetic
    // dispatch could double-fire. Also protects the pill from a rapid
    // double-dispatch (clicking it twice closes a just-opened webview).
    "var now = Date.now();" +
    "if (now - lastFlashOpenAt < 400) return false;" +
    "lastFlashOpenAt = now;" +
    "var clicked = false;" +
    "try { clicked = clickFlashPill(); } catch(_) {}" +
    "if (!clicked) {" +
      "try {" +
        "fetch('http://127.0.0.1:8771/control/open', {" +
          "method:'POST'," +
          "headers:{'content-type':'application/json'}," +
          "body:'{}'," +
          "cache:'no-store'" +
        "}).catch(function(){});" +
      "} catch(err) {}" +
    "}" +
    "return false;" +
  "}" +
  "function installFlashClickIntercept(){" +
    "if (window.__flashUsageClickIntercept) return;" +
    "window.__flashUsageClickIntercept = true;" +
    // Three events + capture phase + document level. This is the strongest
    // intercept the DOM allows: nothing in the bubble path, no ancestor
    // capture listener, and no document-level delegator registered AFTER
    // us can react to the click. Registered BEFORE any attach()/paint
    // call so the very first click after install is already intercepted.
    "document.addEventListener('mousedown', stopFlashNativeNav, true);" +
    "document.addEventListener('pointerdown', stopFlashNativeNav, true);" +
    "document.addEventListener('click', openFlashControls, true);" +
  "}" +
  "installFlashClickIntercept();" +
  // Cursor 3.30's agent/glass window renders the new usage card as
  //   Usage · Resets …
  //   Other Models                 0% used
  //   [bar]
  //   View more details
  // The card is not built by the desktop `$F_` footer template, so
  // findNativeW() cannot see it. Locate the card by visible text instead:
  // the 'used' text node, then its nearest ancestor that also contains
  // 'Other Models'. Hide that container's native row/bar and append a Flash
  // root; the container stays React-owned, so React can keep updating it.
  // The native Usage header and View more details footer stay untouched.
  "function findGlassBox(){" +
    "if (!document.createTreeWalker || !document.body) return null;" +
    "var walker = document.createTreeWalker(document.body, 4);" +
    "var starts = [];" +
    "var n;" +
    "while ((n = walker.nextNode())){" +
      "var t = String(n.nodeValue || '').toLowerCase();" +
      // React renders `${h} used` as two text nodes ('0%' and ' used'), so
      // a single-text-node '% used' search misses the real card. Start at
      // any text node saying 'used'; the ancestor check below verifies the
      // full '% used' string across the element's concatenated textContent.
      "if (t.indexOf('used') >= 0 && n.parentNode) starts.push(n.parentNode);" +
    "}" +
    // Try each 'used' text node independently so a hidden/other card
    // cannot make us target a tray that merely contains both strings.
    "for (var i=0; i<starts.length; i++){" +
      "var box = starts[i];" +
      "for (var depth=0; box && depth<6; depth++){" +
        "var txt = box.textContent || '';" +
        "var low = txt.toLowerCase();" +
        "if (low.indexOf('other models') >= 0 && low.indexOf('% used') >= 0 && txt.length < 400){" +
          // One level up owns the sibling bar; stop if that level is the
          // whole tray (it would take 'View more details' with it).
          "var up = box.parentNode;" +
          "var upText = up ? (up.textContent || '') : '';" +
          "if (up && upText.length < 400 && upText.indexOf('View more details') < 0) box = up;" +
          "return box;" +
        "}" +
        "box = box.parentNode;" +
      "}" +
    "}" +
    "return null;" +
  "}" +
  "function paintGlass(box){" +
    "if (!box) return false;" +
    "var provider = detectProvider() || 'claude';" +
    "postHot(provider);" +
    "var state, sess=null, wk=null, resolvedProvider=provider, api=null;" +
    "if (!latest) state = 'waiting';" +
    "else { var p = pickPair(latest, provider); if (!p) state = 'none'; else { state = p.api ? 'api' : 'data'; sess = p.s; wk = p.w; resolvedProvider = p.p || provider; if (p.api) api = {usdToday: p.usdToday, usdMonth: p.usdMonth}; } }" +
    "var apiKey = api ? (String(api.usdToday) + '/' + String(api.usdMonth)) : null;" +
    // Hide React's row/bar instead of removing them: React still owns those
    // nodes and may remove or update them later. Only our flagged root is
    // ever removed by us. A React re-render can add fresh native children;
    // the loop below hides those on the next attach.
    "var cur=null, dirty=false;" +
    "for (var i=0; i<box.children.length; i++){" +
      "var c=box.children[i];" +
      "if (c[FLAG] === true) { cur=c; continue; }" +
      "if (c.style && c.style.display !== 'none') { c.style.display='none'; dirty=true; }" +
    "}" +
    "if (cur && cur.__state === state && cur.__sess === sess && cur.__wk === wk && cur.__provider === resolvedProvider && cur.__api === apiKey) return dirty;" +
    "var built = buildRoot(state, sess, wk, resolvedProvider, api);" +
    "built.__api = apiKey;" +
    "built.style.cssText += ';width:100%;box-sizing:border-box;';" +
    "if (cur) box.removeChild(cur);" +
    "box.appendChild(built);" +
    "return true;" +
  "}" +
  "var observedGlass = null;" +
  "function paintInto(W){" +
    "var provider = detectProvider() || 'claude';" +
    "postHot(provider);" +
    "var state, sess=null, wk=null, resolvedProvider=provider, api=null;" +
    "if (!latest) state = 'waiting';" +
    "else { var p = pickPair(latest, provider); if (!p) state = 'none'; else { state = p.api ? 'api' : 'data'; sess = p.s; wk = p.w; resolvedProvider = p.p || provider; if (p.api) api = {usdToday: p.usdToday, usdMonth: p.usdMonth}; } }" +
    "var apiKey = api ? (String(api.usdToday) + '/' + String(api.usdMonth)) : null;" +
    "var cur = W.firstChild;" +
    "if (cur && cur[FLAG] === true && cur.__state === state && cur.__sess === sess && cur.__wk === wk && cur.__provider === resolvedProvider && cur.__api === apiKey) return false;" +
    // Wipe W's children — this is the "change what's there" semantic.
    // Removes the native 'Cursor Models: …' text node too; Solid will
    // re-set it on its next reactive write and our observer re-replaces.
    "while (W.firstChild) W.removeChild(W.firstChild);" +
    "var built = buildRoot(state, sess, wk, resolvedProvider, api);" +
    "built.__api = apiKey;" +
    "W.appendChild(built);" +
    "return true;" +
  "}" +
  "var observed = null;" +
  "var mo = null;" +
  // scanGlass is only true on the 2 s interval / data tick / first attach.
  // The body observer fires on every chat-stream mutation and passes false,
  // so we do not walk the whole DOM once per frame while a response streams.
  // Once a glass card is found, its node is cached and re-used until Cursor
  // unmounts it.
  "function attach(scanGlass){" +
  // Attach (or re-attach) the observer to the current W. When Cursor
  // unmounts and remounts the footer (variant switch, resize, chat open)
  // W is replaced — the next attach() picks up the new node.
    "var W = findNativeW();" +
    // §69m-fix 2026-11-06 — once paintInto has REPLACED W's children, the
    // text '% used' is gone, so findNativeW() cannot locate W by that
    // sentinel on the next tick. Before this fallback, `attach()` would
    // then set `observed = null`, disconnect the observer, and the
    // takeover would uninstall itself ~2 seconds after first paint,
    // letting Cursor's native filler come back. If the node we already
    // took over is still mounted, keep using it — Solid's reactive range
    // is still bound to that exact element, so it is the correct target.
    "if (!W && observed && observed.isConnected) W = observed;" +
    "if (W && W === observed) { paintInto(W); return; }" +
    "if (mo) { try { mo.disconnect(); } catch(e){} mo = null; }" +
    "observed = W;" +
    "if (!W) {" +
      "if (!(observedGlass && observedGlass.isConnected) && scanGlass !== false) observedGlass = findGlassBox();" +
      "if (observedGlass && observedGlass.isConnected) paintGlass(observedGlass);" +
      "return;" +
    "}" +
    "mo = new MutationObserver(function(){" +
      // Self-skip: paintInto returns false when no write was needed, so
      // the observer settles on its next tick.
      "if (!observed) return;" +
      "paintInto(observed);" +
    "});" +
    "mo.observe(W, {childList:true, characterData:true, subtree:true});" +
    "paintInto(W);" +
  "}" +
  "function tick(){" +
    "try {" +
      "fetch('http://127.0.0.1:8771/control', {cache:'no-store'})" +
        ".then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); })" +
        ".then(function(d){ latest = d; attach(); })" +
        ".catch(function(){ attach(); });" +
    "} catch(e) { attach(); }" +
  "}" +
  // Body-level observer catches footer mount/unmount (Cursor remounts when
  // switching composer variants or opening a new chat).
  "function startBodyObserver(){" +
    "if (!document.body) { setTimeout(startBodyObserver, 50); return; }" +
    "var rafPending = false;" +
    "var bo = new MutationObserver(function(){" +
      "if (rafPending) return; rafPending = true;" +
      "(window.requestAnimationFrame||setTimeout)(function(){ rafPending=false; attach(false); }, 16);" +
    "});" +
    "bo.observe(document.body, {childList:true, subtree:true});" +
    "attach();" +
  "}" +
  "startBodyObserver();" +
  // Belt-and-braces: data refresh every 15 s, cheap re-attach every 2 s.
  "setInterval(tick, 15000);" +
  "setInterval(attach, 2000);" +
  "tick();" +
  "})();";
if (/[\r\n]/.test(IIFE_BODY)) throw new Error("IIFE_BODY must stay on one line (removeIifeLines removes one line)");
const IIFE_MARKER = `;/*flash-usage-strip-v${createHash("sha256").update(IIFE_BODY).digest("hex").slice(0, 8)}*/`;
const IIFE_FULL = "\n" + IIFE_MARKER + IIFE_BODY + "\n";

// --glass selects the agent/glass bundle; --target still wins when both
// are present (the proof uses that to patch a fake glass file).
function parseArgs(argv) {
  const glass = argv.includes("--glass");
  const rest = glass ? argv.filter((a) => a !== "--glass") : argv;
  const out = parsePatchArgs(rest, glass ? DEFAULT_GLASS_TARGET : DEFAULT_TARGET);
  out.glass = glass;
  return out;
}

function backupPath(target) { return target + ".bak-chat-usage"; }

// State machine (§69i-fix — template is no longer modified):
//   patched:       anchor class present AND the current marker present
//   patched-stale: anchor present, a strip marker of another version (§74d)
//   unpatched:     anchor class present AND no strip marker
//   unknown:       anchor class absent — Cursor renamed the composer wrapper
//                  class name; the IIFE would be a no-op, so refuse to patch
//                  and ask the owner to re-scan
function detectState(src) {
  if (src == null) return "missing";
  const hasAnchor = src.indexOf(ANCHOR_CLASS) !== -1;
  if (!hasAnchor) return "unknown";
  const lines = src.match(new RegExp(`\\n${ANY_STRIP_MARKER_RE.source}`, "g")) || [];
  if (lines.length === 1 && lines[0] === `\n${IIFE_MARKER}`) return "patched";
  return lines.length ? "patched-stale" : "unpatched";
}

// §Cursor-update 2026-12-06: one record of what this patch did to Cursor's
// install, so the panel and doctor can say "the strip is off because the
// composer wrapper was renamed" instead of showing nothing. The id covers the
// IDE bundle and the agent/glass bundle (two files, one feature).
function record(state, target, extra = {}) {
  try {
    recordPatch("chat-strip", { state, target, anchor: ANCHOR_CLASS, ...(process.argv.includes("--glass") ? { glass: true } : {}), ...extra });
  } catch { /* a record never breaks a patch */ }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "patch-chat-usage-strip.mjs: inject a live Flash usage strip above the Cursor composer.\n" +
        "  (no args)   dry-run report\n" +
        "  --apply     patch the live workbench.desktop.main.js\n" +
        "  --revert    restore from .bak-chat-usage\n" +
        "  --json      machine-readable one-shot output\n" +
        "  --glass     patch the agent/glass bundle (workbench.glass.main.js)\n" +
        "  --target P  override the target path (used by the proof)\n",
    );
    return 0;
  }
  if (args.bad) {
    process.stderr.write(`bad arg: ${args.bad}\n`);
    return 64;
  }
  if (args.apply && args.revert) {
    process.stderr.write("--apply and --revert are mutually exclusive\n");
    return 64;
  }

  const target = args.target;
  const info = fileInfo(target);
  if (!info.exists) {
    emit({ ok: false, error: "target-missing", target }, args.json);
    return 2;
  }

  // --revert path -------------------------------------------------------
  if (args.revert) {
    // §74d: revert removes this patch's line(s) from the CURRENT bundle. It
    // used to copy a backup taken before some later Cursor update over the
    // new bundle (an old build restored, reported as success), and it took
    // the context patch with it when that was applied after the strip.
    const current = readTarget(target);
    if (!hasIifeLine(current, ANY_STRIP_MARKER_RE)) {
      emit({ ok: true, action: "revert", target, stateAfter: detectState(current), note: "The strip was not applied; nothing to remove." }, args.json);
      return 0;
    }
    try {
      fs.writeFileSync(target, removeIifeLines(current, ANY_STRIP_MARKER_RE), "utf8");
    } catch (err) {
      emit(writeFailure(err, "--revert"), args.json);
      return 1;
    }
    const after = detectState(readTarget(target));
    const procs = cursorProcesses();
    record(after, target, { action: "revert" });
    emit({
      ok: after === "unpatched",
      action: "revert",
      target,
      backup: backupPath(target),
      stateAfter: after,
      cursorRunning: procs,
      note: procs.length > 0
        ? "Open Cursor windows still hold the patched code in memory. Restart every window."
        : "No Cursor windows were open; the next launch loads the reverted code.",
    }, args.json);
    return after === "unpatched" ? 0 : 2;
  }

  const src = readTarget(target);
  const state = detectState(src);
  if (state === "unknown") {
    record(state, target, { reason: "anchor-not-found" });
    emit({
      ok: false,
      state,
      error: "anchor-not-found",
      target,
      note: "The composer anchor class is not present in this workbench bundle. Cursor renamed the composer DOM. Re-scan with bridge/_scan_chat_anchor.mjs.",
      expectedAnchor: ANCHOR_CLASS,
    }, args.json);
    return 2;
  }

  if (!args.apply) {
    emit({
      ok: true,
      action: "dry-run",
      target,
      size: info.size,
      mtime: info.mtime,
      state,
      wouldPatch: state === "unpatched" || state === "patched-stale",
      backupPresent: fs.existsSync(backupPath(target)),
    }, args.json);
    return 0;
  }

  // --apply path --------------------------------------------------------
  if (state === "patched") {
    record(state, target, { action: "noop" });
    emit({
      ok: true,
      action: "noop-already-patched",
      target,
      state,
      backupPresent: fs.existsSync(backupPath(target)),
    }, args.json);
    return 0;
  }

  // §74d: the base is the bundle without any strip line (an older version
  // of the strip is replaced, not stacked). The backup is a disaster copy of
  // that base, re-taken whenever the base changed (a Cursor update); revert
  // does not depend on it.
  const base = removeIifeLines(src, ANY_STRIP_MARKER_RE);
  const bak = backupPath(target);
  try {
    rebaseBackup(bak, base);
  } catch (err) {
    emit({
      ok: false,
      error: err && err.code === "EACCES" ? "backup-denied" : "backup-failed",
      errno: err && err.code,
      message: err && err.message,
    }, args.json);
    return 2;
  }

  // §69i-fix: append-only patch. The template string is never touched; the
  // IIFE wires itself to the DOM at runtime via MutationObserver, so Solid's
  // compiled child-index walks keep seeing the exact nodes they expect.
  const next = base + IIFE_FULL;
  try {
    fs.writeFileSync(target, next, "utf8");
  } catch (err) {
    emit(writeFailure(err, "--apply"), args.json);
    return 1;
  }

  const afterSrc = readTarget(target);
  const afterState = detectState(afterSrc);
  const procs = cursorProcesses();
  record(afterState, target, { action: "apply", stateBefore: state });
  emit({
    ok: afterState === "patched",
    action: "apply",
    target,
    backup: bak,
    sizeBefore: info.size,
    sizeAfter: fileInfo(target).size, // §74d: bytes, like sizeBefore (was string length)
    stateBefore: state,
    stateAfter: afterState,
    cursorRunning: procs,
    note: procs.length > 0
      ? "Patched on disk. Open Cursor windows still hold the old code in memory; restart every window to see the usage strip. Do not taskkill it."
      : "Patched on disk. Next Cursor launch will show the usage strip above the composer.",
  }, args.json);
  return afterState === "patched" ? 0 : 2;
}

// Export the constants so the proof can build fixtures without duplicating
// the anchor strings (which would be a second place to update when Cursor
// moves the anchor).
export const _internals = {
  ANCHOR_CLASS,
  ANY_STRIP_MARKER_RE,
  IIFE_MARKER,
  IIFE_BODY,
  IIFE_FULL,
  detectState,
  backupPath,
};

// Only run main() when invoked as a script, not when imported by the proof.
import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // §74: serialize with the other workbench patcher (see workbench-lock.mjs).
  const { withWorkbenchLock } = await import("./workbench-lock.mjs");
  process.exit(withWorkbenchLock(main));
}
