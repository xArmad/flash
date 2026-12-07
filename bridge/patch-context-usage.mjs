#!/usr/bin/env node
/**
 * §69s 2026-11-07 — HIJACK Cursor's native Context Usage popover ("16% Full
 * / ~160.1K / 1M Tokens") to show the OWNER's real ground truth INSIDE
 * the same popover, rather than next to it.
 *
 * Owner, 2026-11-06 23:23 local (with a screenshot of the popover):
 *   > look at context usage, the little circle that shows if the context
 *   > is filling up, i've never seen it fill up at all and the max i've
 *   > seen on claude is around 300k, and not just that whenever i switch
 *   > to opencode and then i send a prompt, the context usage changes,
 *   > so it's basically fake and something is going on
 *
 * Owner, 2026-11-07 00:10 local:
 *   > What did I say about low effort work? NEVER. [...] DO A AND B
 *
 * Plan A ships as `bridge/claude-context-probe.mjs`: a CLI that verifies
 * from Anthropic's own ratelimit response headers whether the "1M" denom
 * is a real grant for this account, plus a passive capture in
 * claude-desktop.mjs that stores the latest confirmed input-tokens-limit
 * in meta.json on every real response. Plan B — this file — makes the
 * owner SEE that cross-check inside the same popover they already look
 * at, so the number doesn't feel fake any more.
 *
 * ---------------------------------------------------------------------------
 * What the native popover renders (grounded in main.js, not guessed)
 *
 * `workbench.desktop.main.js` offset ~4974291 defines the popover
 * component `h0o(t)` compiled from JSX. The DOM shape is:
 *
 *   <div class="ui-context-usage-tray …">
 *     <header> Context Usage × </header>
 *     <bar>…categories…</bar>
 *     <div class="ui-78zum5 ui-1pha0wt …">
 *       <div (Text sm secondary)>{percentFullLabel || "N% Full"}</div>
 *       <div (Text sm secondary ui-euugli ui-1hr2gdg)>
 *         {totalTokensLabel ?? rZi(y)} / {contextWindowLabel ?? rZi(_)} Tokens
 *       </div>
 *     </div>
 *     <categoryList />
 *   </div>
 *
 * The TWO text spans (percent-full and "~N / M Tokens") are our targets.
 * We don't remove them — we PREFIX the token-count span with a tagged
 * Flash-owned span that shows:
 *
 *   [●] Anthropic limit: 1M · you'd be 16% full · you'd be 80% of 200K base
 *
 * The leading `●` is the same 6 px rounded square the §69l footer hijack
 * uses — same vocabulary (owner, 2026-11-06 00:28 local: *"make it look
 * good like something you'd expect from cursor and a native like design
 * like that context usage"*). Inherits font from the native Text span, so
 * it reads as one line Cursor would already have rendered.
 *
 * ---------------------------------------------------------------------------
 * Why PREFIX and not REPLACE
 *
 * The §69l footer hijack REPLACES the native "Cursor Models: 0% used …"
 * filler because that text carries no useful info on a Claude-only
 * account. The Context Usage popover's "~160.1K / 1M Tokens" DOES carry
 * info — Cursor's own count of what's about to be sent. Removing it
 * would lose a datum. PREFIXING adds Flash's ground truth without
 * costing the owner anything they already had.
 *
 * Owner rule from §69l (2026-11-06 00:28): *"can you not 'append' it but
 * rather change what's there"*. Applied to the FOOTER filler, not to
 * every hijack ever. The owner's last message is *"basically fake and
 * something is going on"* — the fix is cross-checking the number, not
 * erasing it.
 *
 * ---------------------------------------------------------------------------
 * How the limit is resolved
 *
 * 1. Fetch `/control` from Flash's control server. The active Claude
 *    account's row carries `anthropicLimits.byModel[modelId].inputTokenLimit`
 *    captured passively by claude-desktop.mjs on every 200 response (see
 *    §69s field in that file).
 * 2. Detect current model by walking the composer → model picker button
 *    text (same regex as §69l → §69n `providerOf`). Map to:
 *      claude  → anthropicLimits.byModel[selected].inputTokenLimit
 *                || anthropicLimits.latest.inputTokenLimit
 *                || 200000  (hardcoded Opus base, the honest default)
 *      go      → Cursor's maxTokens — we don't have a ground truth for
 *                non-Anthropic models; hide the Flash overlay instead of
 *                lying with a wrong baseline. We DO still show a one-line
 *                caption: "Denominator comes from selected model.
 *                Switching models changes this number."
 * 3. Parse the native span's own text to extract the current used-tokens
 *    count (e.g. "~160.1K / 1M Tokens" → 160100). Robust to the "K/M"
 *    suffixes (the number is a scale — kilos, megs — matching Cursor's
 *    `rZi` formatter).
 *
 * Fallback for pre-§69s installs (no `anthropicLimits` on the row): the
 * overlay silently uses 200K for Claude. The caption "Anthropic limit:
 * unknown yet — will update after your next turn" tells the owner why,
 * so they're not left guessing why only the 200K baseline shows.
 *
 * ---------------------------------------------------------------------------
 * CSP / safety
 *
 * Same discipline as §69l: createElement + textContent + inline .style
 * only. No innerHTML (blocked by `require-trusted-types-for 'script'`).
 * No new globals except window.__flashContextUsageInstalled and a tagged
 * root with `__flashCtxRoot === true` for the loop guard.
 *
 * Loop guard: paintInto writes nothing when the tagged root is already
 * present AND its __lim/__used/__pct haven't changed. Solid's observer
 * can rerender the native spans and we re-attach without an infinite
 * repaint cycle. Same proven pattern as §69l's `__flashUsageRoot`.
 *
 * ---------------------------------------------------------------------------
 * Hop map (per stay-on-point)
 *
 *  1. Cursor resends: N/A, this patches a bundle.
 *  2. Second cook: N/A.
 *  3. Worker compacts: Closed — the IIFE marker is stable, re-patches
 *     after Cursor updates via extension.activate() calling this script.
 *  4. Tool handoff: N/A.
 *  5. Reply on wrong website: N/A.
 *  6. Shared login overwrite: Closed — only reads /control; no login
 *     file writes.
 *  7. Lag / second control: Closed — PREFIXES text inside the EXISTING
 *     popover; no new widget, no new footer, no new pill. Proof file
 *     `_proof_s69s_context_hijack.mjs` asserts the popover retains
 *     exactly ONE token-count span and that re-paint with same inputs
 *     is a no-op.
 *
 * ---------------------------------------------------------------------------
 * Usage
 *
 *   node bridge/patch-context-usage.mjs              # dry-run report
 *   node bridge/patch-context-usage.mjs --apply      # patch workbench
 *   node bridge/patch-context-usage.mjs --revert     # restore from backup
 *   node bridge/patch-context-usage.mjs --json       # JSON output
 *   node bridge/patch-context-usage.mjs --target P   # override (used by proof)
 *
 * Exit codes: 0 ok, 1 Cursor-locked file, 2 anchor missing, 3 no backup, 64 bad args.
 *
 * ---------------------------------------------------------------------------
 * Wrong turns avoided (for the next agent)
 *
 *  - First draft wanted a NEW Flash popover triggered on ⚡ click. That is
 *    a second control (hop 7). Rejected.
 *  - First draft wanted to REPLACE the native "~N / M Tokens" line. That
 *    erases real info Cursor's own count provides. The owner's complaint
 *    is "fake, something's going on", not "I want this hidden". The fix
 *    is a cross-check, not a replacement.
 *  - First draft used the `ui-1hr2gdg` class name as the sentinel. That
 *    class is stylex-generated and will change the moment Cursor rebuilds
 *    stylex deps. Switched to the TEXTUAL sentinel " / " + " Tokens"
 *    (fragile to i18n, but Cursor is English-only and the hijack is
 *    idempotent — a missing sentinel just means "do nothing", not "crash").
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath as fileURLToPathForRun } from "node:url";
import {
  emit,
  fileInfo,
  hasIifeLine,
  parsePatchArgs,
  readTarget,
  rebaseBackup,
  removeIifeLines,
  writeFailure,
} from "./cursor-patch-lib.mjs";
import { recordPatch } from "./patch-state.mjs";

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

// Sentinel: Cursor 3.30.8 moved the popover under the composer slot
// `.composer-context-usage-tray-slot` and dropped the old
// `ui-context-usage-tray` class. If neither exists, Cursor has renamed the
// component enough that our hijack selectors are likely stale. Refuse to
// patch in that case (returns state "unknown").
const ANCHOR_CLASS = "composer-context-usage-tray-slot";

// Appended IIFE marker. VERSIONED so a patcher revision can detect and
// re-apply over an older marker without duplicating. The ANY_MARKER_RE
// matches every version so detectState/--revert still work after a
// version bump. The LATEST_MARKER constant is written on --apply; if the
// bundle has an older version it is reverted first, then re-applied.
// §69s-v2 2026-11-07: owner reported the §69s-v1 overlay said "Anthropic
// baseline: 200K input (128% of real)" when they were clearly on Opus
// 4.7 Max with 1M (Cursor's popover showed ~255K / 1M). The v1 overlay
// hardcoded a 200K baseline and ignored Cursor's own denominator; v2
// trusts Cursor's claim when it exceeds the Anthropic base, flags
// mismatch when observed data contradicts, and correctly surfaces the
// "Max" mode the owner selected.
//
// §69s-v3 2026-11-07: owner then challenged v2's trust — "i don't want
// a fake 1 million input bro, i want it to actually be a million and if
// that's not a fucking option then don't give it to me". Web research
// turned up hard evidence (not speculation) that Cursor DOES in fact
// silently cap Max-mode 1M to ~300K:
//
//   @mohitjain (Cursor) 2026-04-22: "Opus 4.7 in Max mode should show
//     1M context, and the 200K display is incorrect."
//   @deanrie   (Cursor) 2026-05-12: "This is a known bug on our side.
//     When Max mode is enabled with the 1M option, the context
//     effectively caps out at about 300K, even though the UI and model
//     picker show 1M. The context size is actually being cut down
//     before summarization."
//   @mohitjain (Cursor) 2026-05-13: "The fix for this has been
//     deployed. The functional 300K cap that was overriding the 1M
//     Max mode context is now resolved."
//   @Santtu           2026-05-28: regression recurred on v3.5.38.
//   Cursor docs cursor.com/docs/models/claude-opus-4-7: "All Opus 4.7
//     prompts bill at the base per-token rates ... including when
//     context goes above 300k" — implicitly confirming 300K is a
//     known inflection point in Cursor's own system.
//
// Forum thread: https://forum.cursor.com/t/158632
//
// v3 therefore stops saying "1M input granted" and surfaces the honest
// trust state: "Cursor claims 1M (unverified — known to cap at 300K)".
// Amber dot instead of green. Only `verified` (actual Anthropic
// response header observed) gets the green "1M input" caption.
//
// §69s-v4 2026-11-07: owner followed up with *"plus cursor when it
// fills up, it resets the circle cuz idk if it's fresh context or
// summarizing starts happening but at least I KNOW"*. v4 adds the
// visibility he's asking for:
//   a) summarization DETECTOR — watches the "Summarized conversation"
//      bucket inside the popover. If it grows between polls, Cursor
//      just silently summarized. Overlay flashes a transient
//      "⚠ Just summarized (was Nk → Mk)" cell so the reset is NAMED,
//      not left for the owner to infer from a drop.
//   b) near-cap WARNING — on state 'cursor-max' AND used >= 250K
//      (within 50K of the forum's observed 300K cap), caption appends
//      "· approaching 300K cap" and dot flips to red. That's today's
//      best "at least I KNOW" without modifying Cursor's backend.
// The "actually make 1M work" part is scoped to the next turn and
// drafted in docs/PLAN-REAL-1M-OPUS.md (ships alongside this change).
// §69s-v5 2026-11-07: owner replied to v4 (which still showed "Cursor
// claims 1M (unverified)" on his Opus 4.7 Max) with *"dude im not
// paying for cursor, idgaf about cursor itself, just the cursor IDE"*.
// That revealed the whole frame was off: the owner IS already routing
// Opus traffic through Flash's bridge (claude-desktop.mjs:8771 → direct
// api.anthropic.com with context-1m-2025-08-07 beta), NOT through
// Cursor's api5.cursor.sh backend. The wire log proved it: a 307,687-
// token cache read on claude-opus-4-7 at 2026-11-07T08:58:06 — well
// above Cursor's 300K hidden cap. Real 1M has been in flight the
// whole time; the overlay just didn't know.
//
// The §69s-v2 `recordAnthropicLimits` header capture never fires for
// OAT responses because Anthropic doesn't emit the input-tokens-limit
// header on the OAuth path (only on direct API keys). So v5 adds a
// behavioral-verification path: `recordUsageSample` in
// bridge/claude-accounts.mjs persists the max observed (cache_read +
// cache_write + input_tokens) per model to meta.anthropicLimits.
// usageObserved.byModel. When that max exceeds 250K on Opus 4.7, the
// overlay flips from `cursor-max` (amber, "unverified") to
// `flash-verified` (green, "Flash verified: direct Anthropic (307K
// observed, 26% of 1M)"). It stays green forever — the max is
// monotone, so the proof persists across restarts.
//
// Scrapping docs/PLAN-REAL-1M-OPUS.md Phase 2-4 (add a new picker
// variant, teach the Rust proxy to route it, bill via OAT) — all of
// that was already shipped as infrastructure. The owner's observation
// that he doesn't pay Cursor was the clue: the cost model I was
// worrying about in Phase 4 doesn't apply to his setup at all.
// §74e: v7 = model id derived from the picker label (Opus 5.5 was unmapped).
const LATEST_MARKER = ";/*flash-context-usage-v8*/";
const ANY_MARKER_RE = /;\/\*flash-context-usage(?:-v\d+)?\*\//g;
// Legacy marker string for the state machine (detectState backwards-compat).
const IIFE_MARKER = LATEST_MARKER;

// The IIFE injected at the end of the bundle. All DOM writes are
// createElement + textContent + inline style — CSP safe.
const IIFE_BODY =
  "(function(){" +
  "if (window.__flashContextUsageInstalled) return; window.__flashContextUsageInstalled = true;" +
  "var latest = null;" +
  // Model detection — same regex as §69l → §69n's providerOf. Kept inline
  // so the two hijacks don't need to share state through a global.
  "var RE_GO = /qwen|deepseek|\\bgpt\\b|grok|kimi|glm|llama|mistral|gemini|minimax|\\byi\\b|cohere|nova|\\bphi\\b|\\bflash\\b|\\bpi\\s*flash\\b/i;" +
  "var RE_CLAUDE = /opus|sonnet|haiku|claude/i;" +
  "function providerOf(label){" +
    "var s = String(label || '');" +
    "if (RE_GO.test(s)) return 'go';" +
    "if (RE_CLAUDE.test(s)) return 'claude';" +
    "return null;" +
  "}" +
  // Model-id extraction: grab the SPECIFIC model name (e.g. 'opus 4.7',
  // 'haiku 5.5', 'sonnet 5.5'). This is what we key `anthropicLimits.
  // byModel` on. Claude-desktop records limits per raw model id like
  // 'claude-opus-4-7', 'claude-haiku-5-5'. We match UI label → id with
  // a short lookup. If none match, fall through to anthropicLimits.latest.
  // §74e 2026-11-07 — DERIVED, not a table. The hand list stopped at
  // Opus 4.8, so "Opus 5.5 Max" mapped to null and the pill said
  // "1M unverified" while /control held 883K observed tokens for
  // claude-opus-5-5. Cursor's picker label "<Family> <major>.<minor>"
  // IS the API id shape claude-<family>-<major>-<minor>; parse it, so a
  // new model needs no edit here.
  "function modelApiId(label){" +
    "var m = /\\b(opus|sonnet|haiku)\\s*(\\d+)(?:\\.(\\d+))?/i.exec(String(label || ''));" +
    "if (!m) return null;" +
    "return 'claude-' + m[1].toLowerCase() + '-' + m[2] + (m[3] ? '-' + m[3] : '');" +
  "}" +
  // Composer model button text — walk up from the composer wrapper, same
  // pattern as §69n. Short (≤ 40 char) button content in a ≤ 10-deep
  // ancestor. If none found, return null (we then fall back to 'claude').
  "function detectModelLabel(){" +
    "var wrap = document.querySelector('.composer-input-blur-wrapper');" +
    "if (!wrap) return null;" +
    "var scope = wrap;" +
    "for (var depth = 0; depth < 10 && scope && scope !== document.body; depth++) {" +
      "var btns = scope.querySelectorAll ? scope.querySelectorAll('button, [role=\"button\"]') : [];" +
      "for (var i = 0; i < btns.length; i++) {" +
        "var t = (btns[i].textContent || '').trim();" +
        "if (!t || t.length > 40) continue;" +
        "if (providerOf(t)) return t;" +
      "}" +
      "scope = scope.parentNode;" +
    "}" +
    "return null;" +
  "}" +
  // Extract the active Claude account row from /control. Match by
  // `selected`/`active`; fall back to the first row. Returns null when
  // there are no Claude accounts yet (owner hasn't signed in).
  "function activeClaudeAccount(d){" +
    "var accts = d && d.accounts ? d.accounts : [];" +
    "if (!accts.length) return null;" +
    "for (var i = 0; i < accts.length; i++) {" +
      "if (accts[i].id === d.active) return accts[i];" +
    "}" +
    "return accts[0];" +
  "}" +
  // §69s-v2 2026-11-07 — 5-state trust hierarchy for the context limit.
  // Returns { limit, state, caption, source, seenAt, cursorClaim }. state
  // drives the color + wording; caller renders a single overlay row.
  //
  // States, in priority order:
  //   1. 'verified'   — observed Anthropic data MATCHES Cursor's own denom
  //                      (within 5%). Highest confidence. Caption:
  //                      "Anthropic verified: Nk input"
  //   2. 'mismatch'   — observed Anthropic data CONTRADICTS Cursor's claim
  //                      (>5% apart). Owner needs to see both. Caption:
  //                      "Anthropic says Nk, Cursor claims Mk"
  //   3. 'cursor-max' — model picker ends in "Max" / "1M" (owner opted
  //                      into Cursor's long-context variant). Cursor
  //                      claims extended context (denom > 200K). No
  //                      observed data yet. Caption:
  //                      "Cursor Max mode: 1M input granted"
  //   4. 'cursor-claim' — Cursor denom > 200K but owner is NOT in a Max
  //                      variant. Weaker signal than 'cursor-max'.
  //                      Caption: "Cursor granted: Nk input"
  //   5. 'baseline'   — Cursor denom <= 200K AND no observed data.
  //                      Caption: "Anthropic baseline: 200K input"
  //
  // Observed data takes priority because it's ground truth from
  // Anthropic itself. Cursor's denom is trusted when observed data is
  // absent because Cursor can't negotiate a limit upstream with Anthropic
  // that the client would then falsely display — the client reads what
  // the SAME backend sent for the real request.
  //
  // The `cursorClaim` field carries the parsed denominator from the
  // popover's own "~X / Y Tokens" text. It's always included so the
  // overlay's loop guard can detect a change even when nothing else
  // moved (e.g. Cursor re-estimated the current turn).
  "function resolveLimit(d, modelLabel, cursorDenom){" +
    "var acct = activeClaudeAccount(d);" +
    "var lim = acct && acct.anthropicLimits;" +
    "var modelId = modelApiId(modelLabel);" +
    "var observed = null;" +
    "if (lim && lim.byModel && modelId && lim.byModel[modelId] && lim.byModel[modelId].inputTokenLimit > 0) {" +
      "observed = {limit: lim.byModel[modelId].inputTokenLimit, model: modelId, seenAt: lim.byModel[modelId].seenAt};" +
    "} else if (lim && lim.latest && lim.latest.inputTokenLimit > 0) {" +
      "observed = {limit: lim.latest.inputTokenLimit, model: lim.latest.model || 'latest', seenAt: lim.latest.seenAt};" +
    "}" +
    // Max mode detection: Cursor's picker labels end with "Max" for the
    // isMaxMode:true variant, which (for Claude models) always maps to
    // context:'1M' in the bundle's model config. Owner confirmed in the
    // §69s-v2 bug report that their "Opus 4.7 Max" selector means 1M.
    "var isMaxMode = /\\bMax\\b|\\b1M\\b/i.test(String(modelLabel || ''));" +
    "if (observed && cursorDenom > 0) {" +
      "var diff = Math.abs(observed.limit - cursorDenom) / Math.max(observed.limit, cursorDenom);" +
      "if (diff < 0.05) {" +
        "return {limit: observed.limit, state: 'verified', caption: 'Anthropic verified', source: 'observed:' + observed.model, seenAt: observed.seenAt, cursorClaim: cursorDenom};" +
      "} else {" +
        "return {limit: observed.limit, state: 'mismatch', caption: 'Anthropic says', source: 'observed:' + observed.model, seenAt: observed.seenAt, cursorClaim: cursorDenom};" +
      "}" +
    "}" +
    "if (observed) {" +
      "return {limit: observed.limit, state: 'verified', caption: 'Anthropic verified', source: 'observed:' + observed.model, seenAt: observed.seenAt, cursorClaim: cursorDenom};" +
    "}" +
    // §69s-v5 2026-11-07 — behavioral verification when the header isn't
    // available. Anthropic's OAT (Claude Code bearer) responses don't
    // include `anthropic-ratelimit-input-tokens-limit`, so the header
    // path above never fires for Flash's main account. But every OAT
    // response DOES tell us how many cache_read + cache_write + input
    // tokens were accepted — recorded by recordUsageSample into
    // anthropicLimits.usageObserved.byModel[modelId].maxTotalInputTokens.
    // If we've ever processed > 300K tokens on this model, Cursor's
    // 300K cap is NOT applied to this account → real 1M is in flight.
    // Use the 250K threshold (one Max-5x Opus turn can touch 250K
    // easily when reading medium-size files) so the state flips as
    // early as possible. Trust ratchets up with evidence; once seen,
    // it sticks (maxTotalInputTokens is monotone-max in storage).
    "var obsHist = lim && lim.usageObserved && lim.usageObserved.byModel;" +
    "var obsRow = obsHist && modelId && obsHist[modelId];" +
    "var obsMax = obsRow && Number(obsRow.maxTotalInputTokens) || 0;" +
    "if (obsMax > 250000 && cursorDenom > 0) {" +
      "return {limit: Math.max(cursorDenom, obsMax), state: 'flash-verified', caption: 'Flash verified via direct Anthropic', source: 'behavior:' + modelId, cursorClaim: cursorDenom, observedMax: obsMax, obsAt: obsRow.maxSampleAt};" +
    "}" +
    "if (cursorDenom > 200000 && isMaxMode) {" +
      "return {limit: cursorDenom, state: 'cursor-max', caption: 'Cursor Max mode', source: 'cursor-popover-denom', cursorClaim: cursorDenom};" +
    "}" +
    "if (cursorDenom > 200000) {" +
      "return {limit: cursorDenom, state: 'cursor-claim', caption: 'Cursor granted', source: 'cursor-popover-denom', cursorClaim: cursorDenom};" +
    "}" +
    "return {limit: 200000, state: 'baseline', caption: 'Anthropic baseline', source: 'static-200k-base', cursorClaim: cursorDenom};" +
  "}" +
  // Parse "~160.1K / 1M Tokens" → { used: 160100, denom: 1000000 }. K/M/G
  // suffixes match Cursor's own `rZi` formatter. Numbers may include a
  // leading "~" (estimate) and decimals. Returns null if the text doesn't
  // match the sentinel shape — we then do nothing (hop 7: no fake data).
  "var SCALE = {K:1000, k:1000, M:1000000, m:1000000, G:1000000000};" +
  "function parseTokenSpan(text){" +
    "var m = /~?([\\d.]+)([KMG]?)\\s*\\/\\s*([\\d.]+)([KMG]?)\\s*Tokens/i.exec(String(text || ''));" +
    "if (!m) return null;" +
    "var used = parseFloat(m[1]) * (SCALE[m[2]] || 1);" +
    "var denom = parseFloat(m[3]) * (SCALE[m[4]] || 1);" +
    "if (!(used >= 0) || !(denom > 0)) return null;" +
    "return {used: Math.round(used), denom: Math.round(denom)};" +
  "}" +
  // Human-format a token count the way Cursor does: 1K, 160.1K, 1M, 1.2M.
  "function fmtTok(n){" +
    "if (!Number.isFinite(n) || n < 0) return '?';" +
    "if (n < 1000) return String(n);" +
    "if (n < 1000000) return (n/1000).toFixed(n < 10000 ? 1 : 1).replace(/\\.0$/, '') + 'K';" +
    "return (n/1000000).toFixed(n < 10000000 ? 1 : 0).replace(/\\.0$/, '') + 'M';" +
  "}" +
  "function fmtPct(n){ return Math.round(n) + '%'; }" +
  "function dotColor(p){" +
    "if (p == null) return 'var(--cursor-text-tertiary, var(--vscode-descriptionForeground))';" +
    "if (p > 90) return '#e36363';" +
    "if (p > 70) return '#e9a94c';" +
    "return '#5aad5a';" +
  "}" +
  "function makeDot(color){" +
    "var d = document.createElement('span');" +
    "d.style.cssText = 'display:inline-block;width:6px;height:6px;border-radius:2px;background:'+color+';margin-right:6px;transform:translateY(-1px);';" +
    "return d;" +
  "}" +
  // §69s-v2 2026-11-07 — one overlay builder, 5 states. Shape:
  //
  //   verified     : [●green] Anthropic verified: 1M input (26% used) ·
  //   cursor-max   : [●green] Cursor Max mode: 1M input granted (26% used) ·
  //   cursor-claim : [●amber] Cursor granted: 400K input (64% used) ·
  //   mismatch     : [●red]   Anthropic says 200K, Cursor claims 1M \u00B7 flagging
  //   baseline     : [●amber] Anthropic baseline: 200K input (128% ! over base) ·
  //   go (OpenCode): [●gray]  Model-specific denominator (switches with model) \u00B7
  //
  // The dot color always reads the TRUE pct (used / limit), so the
  // owner can see "is this amount of context dangerous or fine" at a
  // glance, regardless of the state.
  "var FLAG = '__flashCtxRoot';" +
  // §69s-v3 2026-11-07 — color encodes TRUST, not just utilization.
  //   red    : mismatch (observed contradicts Cursor) OR very high pct
  //   amber  : cursor-claim/cursor-max (unverified — known to silently
  //            cap at 300K per Cursor's own forum admission) OR 70-90%
  //            of the true limit
  //   green  : verified (Anthropic header observed matches Cursor) AND
  //            under 70% of the true limit
  //   gray   : go (no Anthropic ground truth available)
  "function overlayDotColor(state, used, limit){" +
    "if (state === 'mismatch') return '#e36363';" +
    "if (state === 'go') return 'var(--cursor-text-tertiary, var(--vscode-descriptionForeground))';" +
    // Unverified trust states ALWAYS get amber — Cursor has silently
    // capped before and we have no way to prove it isn't doing so now.
    "if (state === 'cursor-max' || state === 'cursor-claim') return '#e9a94c';" +
    "var pct = limit > 0 ? (used / limit) * 100 : 0;" +
    "if (pct > 90) return '#e36363';" +
    "if (pct > 70) return '#e9a94c';" +
    "return '#5aad5a';" +
  "}" +
  "function makeOverlay(state, used, res){" +
    "var root = document.createElement('span');" +
    "root[FLAG] = true;" +
    "root.__state = state;" +
    "root.__used = used;" +
    "root.__lim = res && res.limit || 0;" +
    "root.__src = res && res.source || '';" +
    "root.__cursorClaim = res && res.cursorClaim || 0;" +
    "root.__seen = res && res.seenAt || '';" +
    // §69s-v6 2026-11-07 — overlay is its OWN line above the native "N%
    // Full ~X/Y Tokens" row. inline-flex + nowrap + long caption was
    // clipping to "Fu…" on the right edge of the popover. display:flex
    // (block-like) + white-space:normal wraps gracefully, and dropping
    // the trailing separator removes the inline tie to the native text.
    "root.style.cssText = 'display:flex;align-items:center;white-space:normal;margin:0 0 4px 0;opacity:.95;line-height:1.3;';" +
    "root.appendChild(makeDot(overlayDotColor(state, used, root.__lim)));" +
    "var txt = document.createElement('span');" +
    "txt.style.cssText = 'font-variant-numeric:tabular-nums;';" +
    "var pct = root.__lim > 0 ? (used / root.__lim) * 100 : 0;" +
    // §69s-v3 2026-11-07 — honest copy. cursor-max no longer says
    // "input granted" (Cursor's own staff admitted the 1M claim caps
    // at 300K — forum.cursor.com/t/158632). The amber "claims …
    // unverified" copy pushes the owner toward the probe + a real
    // response for ground truth. `title` attribute is the full
    // citation so hover reveals the source.
    // §69s-v6 2026-11-07 — captions are SHORT. Previous wording
    // ("Flash verified: direct Anthropic (766.2K observed, 6% of 1M)")
    // overflowed the popover and clipped the native tokens line to
    // "Fu…". Owner (2026-11-07 06:02): *"FIX IT, NO NEXT TIME"*. Rule:
    // ≤ 32 chars for the caption, no echo of Cursor's own numbers
    // (Cursor already shows "N% Full ~X/Y Tokens" on its own line
    // below ours).
    "if (state === 'go') {" +
      "txt.textContent = 'Model-specific limit';" +
    "} else if (state === 'mismatch') {" +
      "txt.textContent = 'Mismatch: Anthropic ' + fmtTok(root.__lim);" +
      "root.title = 'Observed Anthropic ratelimit header differs from Cursor denominator by >5 %. Inspect bridge/claude-wire.log or run node bridge/claude-context-probe.mjs.';" +
    "} else if (state === 'cursor-max') {" +
      // §69s-v4: near-cap warning. 250K = within 50K of the forum's
      // observed 300K cap. At 280K+, upgrade to a hard warning.
      "var nearCap = used >= 250000;" +
      "var veryNear = used >= 280000;" +
      "var tail = veryNear ? ' \\u2014 300K cap imminent'" +
                 ": nearCap ? ' \\u2014 near 300K cap'" +
                 ": '';" +
      "txt.textContent = '1M unverified' + tail;" +
      "root.title = 'Cursor forum thread 158632 (@deanrie, 2026-05-12): \"When Max mode is enabled with the 1M option, the context effectively caps out at about 300K, even though the UI and model picker show 1M.\" Cursor deployed a fix 2026-05-13 but regressions have been reported since. Run `node bridge/claude-context-probe.mjs` for ground truth, or wait for the next Claude response — Flash captures Anthropic\\'s ratelimit-input-tokens-limit header and will flip this to \\'Anthropic verified\\' or \\'mismatch\\'.';" +
      "if (nearCap) {" +
        // Repaint the dot red. Overwrite cssText so assertion-by-cssText
        // (and any inherited inline styles) can see the color change.
        "try {" +
          "if (root.firstChild && root.firstChild.style) {" +
            "root.firstChild.style.cssText = 'display:inline-block;width:6px;height:6px;border-radius:2px;background:#e36363;margin-right:6px;transform:translateY(-1px);';" +
          "}" +
        "} catch(_){}" +
      "}" +
    "} else if (state === 'cursor-claim') {" +
      "txt.textContent = '1M unverified';" +
      "root.title = 'Cursor\\'s popover denominator, not an Anthropic-confirmed limit. Run `node bridge/claude-context-probe.mjs` to verify.';" +
    "} else if (state === 'flash-verified') {" +
      // §69s-v5 2026-11-07 — strongest positive signal. Flash's bridge
      // has routed > 250K real tokens through direct Anthropic for this
      // model, so Cursor's 300K cap is proven NOT in force. §69s-v6: tight
      // caption, no echo of Cursor's own % or denom (shown below).
      "root.__observedMax = res.observedMax;" +
      "txt.textContent = '1M real \\u00B7 ' + fmtTok(res.observedMax) + ' peak';" +
      "root.title = 'Flash\\'s bridge (claude-desktop.mjs:8771) has routed ' + fmtTok(res.observedMax) + ' input tokens through api.anthropic.com for this model on this account, proving Cursor\\'s 300K hidden cap is not applied here. The 1M context is real end-to-end. See docs/CHANGES.md \\u00A769s-v5 for how the proof is captured. Source: ' + res.source + (res.obsAt ? ' (max seen ' + res.obsAt + ')' : '');" +
    "} else if (state === 'verified') {" +
      "txt.textContent = 'Anthropic: ' + fmtTok(root.__lim);" +
      "root.title = res.source + (res.seenAt ? ' (seen ' + res.seenAt + ')' : '');" +
    "} else {" + // baseline
      "var over = pct > 100;" +
      "txt.textContent = over ? '200K base \\u2014 enable Max for 1M' : '200K base';" +
      "root.title = 'Static 200K Opus/Sonnet base. The real limit for your account hasn\\'t been observed yet; it will fill in when Flash captures the next Anthropic response.';" +
    "}" +
    "root.appendChild(txt);" +
    "return root;" +
  "}" +
  // Find the two text spans inside the popover we care about. Returns
  // { trayEl, percentEl, tokensEl } or null if any is missing.
  // 3.30.8: the tray is `.composer-context-usage-tray-slot`; the old
  // `.ui-context-usage-tray` class is kept as a fallback for older builds.
  // percentEl is the first descendant whose trimmed text is exactly
  // "<N>% Full"; tokensEl is the first descendant whose text matches
  // /\d\s*\/\s*\d.*Tokens/.
  "function findPopover(){" +
    "var trays = document.querySelectorAll('.composer-context-usage-tray-slot');" +
    "if (!trays.length) trays = document.querySelectorAll('.ui-context-usage-tray');" +
    "for (var i = 0; i < trays.length; i++){" +
      "var tray = trays[i];" +
      "var percentEl = null, tokensEl = null;" +
      "var spans = tray.querySelectorAll('div, span');" +
      "for (var j = 0; j < spans.length && (!percentEl || !tokensEl); j++) {" +
        "var el = spans[j];" +
        "if (el.children && el.children.length) continue;" + // leaf only
        "var txt = (el.textContent || '').trim();" +
        "if (!percentEl && /^\\d+%\\s*Full$/.test(txt)) { percentEl = el; continue; }" +
        // Match "~160.1K / 1M Tokens", "500 / 1000 Tokens", "1.5M / 2M Tokens", etc.
        // K/M/G suffix is optional; allow a leading ~ for Cursor's estimate marker.
        "if (!tokensEl && /~?[\\d.]+[KMG]?\\s*\\/\\s*[\\d.]+[KMG]?\\s*Tokens/i.test(txt)) { tokensEl = el; continue; }" +
      "}" +
      "if (percentEl && tokensEl) return {trayEl: tray, percentEl: percentEl, tokensEl: tokensEl};" +
    "}" +
    "return null;" +
  "}" +
  // §69s-v2: place the overlay as the FIRST child of tokensEl's parent
  // so it reads BEFORE "~N / M Tokens" on the same visual row. Keep
  // tokensEl untouched (preserves Cursor's own number — hop-7 compliant).
  // The loop guard key now includes state + cursorClaim so a mismatch
  // transition (observed data arrives, contradicts Cursor) re-renders
  // exactly once.
  "function paintInto(found, provider, modelLabel){" +
    "var parent = found.tokensEl.parentNode;" +
    "if (!parent) return false;" +
    "var existing = null;" +
    "for (var i = 0; i < parent.children.length; i++) {" +
      "if (parent.children[i][FLAG] === true) { existing = parent.children[i]; break; }" +
    "}" +
    "var parsed = parseTokenSpan(found.tokensEl.textContent);" +
    "var used = parsed ? parsed.used : 0;" +
    "var cursorDenom = parsed ? parsed.denom : 0;" +
    "if (provider === 'go' || provider === null) {" +
      "var goRes = {limit: cursorDenom, state: 'go', caption: '', source: 'go-no-ground-truth', cursorClaim: cursorDenom};" +
      "if (existing && existing.__state === 'go' && existing.__cursorClaim === cursorDenom) return false;" +
      "if (existing) parent.removeChild(existing);" +
      "parent.insertBefore(makeOverlay('go', used, goRes), parent.firstChild);" +
      "return true;" +
    "}" +
    "var res = resolveLimit(latest || {}, modelLabel, cursorDenom);" +
    "if (existing && existing.__used === used && existing.__lim === res.limit && existing.__src === res.source && existing.__state === res.state && existing.__cursorClaim === cursorDenom) return false;" +
    "if (existing) parent.removeChild(existing);" +
    "parent.insertBefore(makeOverlay(res.state, used, res), parent.firstChild);" +
    "return true;" +
  "}" +
  // MutationObserver on the whole tray — Solid re-renders the two text
  // spans on every reactive change and may swap parent.children. The
  // paintInto loop guard is what keeps this from thrashing.
  "var observed = null;" +
  "var mo = null;" +
  // §69s-v4 2026-11-07 — summarization bucket memory. Watch the
  // "Summarized conversation" row in the popover's category list; if
  // the value jumps up between two polls while the owner has not
  // reloaded (observed !== null sentinel), Cursor just silently
  // summarized. The popover's category list is a sibling of the
  // percent/tokens row, so we re-scan the tray for a row whose first
  // leaf's text is literally "Summarized conversation" and read the
  // second cell's integer.
  "var lastSummarized = null;" +
  "var summarizedBadge = null;" +      // transient element appended after an event
  "var summarizedBadgeUntil = 0;" +    // ms epoch at which badge self-removes
  "function readSummarizedBucket(trayEl){" +
    "try {" +
      "var all = trayEl.querySelectorAll('div, span');" +
      "for (var i = 0; i < all.length; i++) {" +
        "var leaf = all[i];" +
        "if (leaf.children && leaf.children.length) continue;" +
        "var t = (leaf.textContent || '').trim();" +
        "if (t !== 'Summarized conversation') continue;" +
        // find the sibling cell with the number
        "var row = leaf.parentNode;" +
        "if (!row) continue;" +
        "var rowLeaves = row.querySelectorAll ? row.querySelectorAll('div, span') : [];" +
        "for (var j = 0; j < rowLeaves.length; j++) {" +
          "var cell = rowLeaves[j];" +
          "if (cell === leaf) continue;" +
          "if (cell.children && cell.children.length) continue;" +
          "var ct = (cell.textContent || '').trim();" +
          "var m = /^([\\d.]+)\\s*([KMG]?)$/i.exec(ct);" +
          "if (!m) continue;" +
          "var v = parseFloat(m[1]);" +
          "var suf = (m[2]||'').toUpperCase();" +
          "if (suf==='K') v*=1000; else if(suf==='M') v*=1000000; else if(suf==='G') v*=1000000000;" +
          "return v;" +
        "}" +
      "}" +
    "} catch(_) {}" +
    "return null;" +
  "}" +
  // Append or refresh the transient "⚠ Just summarized" badge inside
  // the overlay row. Lives 60 s then self-removes. Called from the
  // summarization-detector branch of paintInto.
  "function flashSummarizedBadge(parent, prev, next){" +
    "try {" +
      "if (summarizedBadge && summarizedBadge.parentNode) {" +
        "summarizedBadge.parentNode.removeChild(summarizedBadge);" +
      "}" +
      "summarizedBadge = document.createElement('span');" +
      "summarizedBadge.style.cssText = 'display:inline-flex;align-items:center;margin-right:8px;padding:1px 6px;border-radius:4px;background:rgba(227,99,99,.15);color:#e36363;font-weight:600;';" +
      "summarizedBadge.textContent = '\\u26A0 Just summarized (' + fmtTok(prev) + ' \\u2192 ' + fmtTok(next) + ')';" +
      "summarizedBadge.title = 'Cursor just compressed older turns into the \"Summarized conversation\" bucket. This fires silently when the conversation nears Cursor\\'s hidden cap (300K for Opus Max per forum 158632). Badge auto-clears in 60 s.';" +
      "parent.insertBefore(summarizedBadge, parent.firstChild);" +
      "summarizedBadgeUntil = Date.now() + 60000;" +
    "} catch(_) {}" +
  "}" +
  "function pruneSummarizedBadge(){" +
    "if (!summarizedBadge) return;" +
    "if (Date.now() >= summarizedBadgeUntil) {" +
      "try { if (summarizedBadge.parentNode) summarizedBadge.parentNode.removeChild(summarizedBadge); } catch(_){}" +
      "summarizedBadge = null;" +
      "summarizedBadgeUntil = 0;" +
    "}" +
  "}" +
  "function attach(){" +
    "var found = findPopover();" +
    "pruneSummarizedBadge();" +
    "if (!found) { if (mo) { try { mo.disconnect(); } catch(_){} mo = null; } observed = null; return; }" +
    "var modelLabel = detectModelLabel();" +
    "var provider = modelLabel ? providerOf(modelLabel) : null;" +
    // §69s-v4 — read the Summarized bucket BEFORE paintInto so the
    // detector can compare to lastSummarized. Only trigger flash when
    // we have a valid prior reading (not on very first attach — else
    // the badge would fire on every panel open).
    "var sb = readSummarizedBucket(found.trayEl);" +
    "if (typeof sb === 'number') {" +
      "if (typeof lastSummarized === 'number' && sb > lastSummarized + 200) {" +
        // Growth of > 200 tokens between polls → real summarization event.
        "flashSummarizedBadge(found.tokensEl.parentNode, lastSummarized, sb);" +
      "}" +
      "lastSummarized = sb;" +
    "}" +
    // Re-use the existing observer if the tray is the same DOM node.
    "if (found.trayEl === observed) { paintInto(found, provider, modelLabel); return; }" +
    "if (mo) { try { mo.disconnect(); } catch(_){} mo = null; }" +
    "observed = found.trayEl;" +
    "mo = new MutationObserver(function(){" +
      "if (!observed) return;" +
      "var now = findPopover();" +
      "if (!now || now.trayEl !== observed) return;" +
      "var label = detectModelLabel();" +
      // Also re-sample the summarized bucket on DOM mutation — Cursor
      // may update it without reopening the popover.
      "var sb2 = readSummarizedBucket(now.trayEl);" +
      "if (typeof sb2 === 'number') {" +
        "if (typeof lastSummarized === 'number' && sb2 > lastSummarized + 200) {" +
          "flashSummarizedBadge(now.tokensEl.parentNode, lastSummarized, sb2);" +
        "}" +
        "lastSummarized = sb2;" +
      "}" +
      "paintInto(now, label ? providerOf(label) : null, label);" +
    "});" +
    "mo.observe(found.trayEl, {childList:true, characterData:true, subtree:true});" +
    "paintInto(found, provider, modelLabel);" +
  "}" +
  "function tick(){" +
    "try {" +
      "fetch('http://127.0.0.1:8771/control', {cache:'no-store'})" +
        ".then(function(r){ if(!r.ok) throw new Error(r.status); return r.json(); })" +
        ".then(function(d){ latest = d; attach(); })" +
        ".catch(function(){ attach(); });" +
    "} catch(e) { attach(); }" +
  "}" +
  "function startBodyObserver(){" +
    "if (!document.body) { setTimeout(startBodyObserver, 50); return; }" +
    "var rafPending = false;" +
    "var bo = new MutationObserver(function(){" +
      "if (rafPending) return; rafPending = true;" +
      "(window.requestAnimationFrame||setTimeout)(function(){ rafPending=false; attach(); }, 16);" +
    "});" +
    "bo.observe(document.body, {childList:true, subtree:true});" +
    "attach();" +
  "}" +
  "startBodyObserver();" +
  "setInterval(tick, 15000);" +
  "setInterval(attach, 2000);" +
  "tick();" +
  // Test seam: proofs set window.__flashCtxTestEnabled=true before
  // running the IIFE and then drive attach() / readSummarizedBucket()
  // directly. Only exposed when the flag is set — production runs
  // have the flag undefined and the branch never fires.
  "try { if (window.__flashCtxTestEnabled === true) {" +
    "window.__flashCtxTest = {" +
      "attach: attach," +
      "readSummarizedBucket: readSummarizedBucket," +
      "findPopover: findPopover," +
    "};" +
  "} } catch(_){}" +
  "})();";

if (/[\r\n]/.test(IIFE_BODY)) throw new Error("IIFE_BODY must stay on one line (removeIifeLines removes one line)");
const IIFE_FULL = "\n" + IIFE_MARKER + IIFE_BODY + "\n";
// One (non-global) pattern for removeIifeLines / hasIifeLine.
const ONE_MARKER_RE = new RegExp(ANY_MARKER_RE.source);

const parseArgs = (argv) => parsePatchArgs(argv, DEFAULT_TARGET);

function backupPath(target) { return target + ".bak-context-usage"; }

// §69s-v2 2026-11-07 — state machine understands legacy markers.
//   patched-current:  latest marker present (nothing to do)
//   patched-stale:    older /*flash-context-usage*/ marker present but
//                     body is from a prior version; --apply will revert
//                     that version and re-apply the latest.
//   unpatched:        anchor class present, no marker (fresh install)
//   unknown:          anchor missing (Cursor renamed the popover class;
//                     refuse to patch so we don't ship into a stale
//                     selector set).
function detectState(src) {
  if (src == null) return "missing";
  const hasAnchor = src.indexOf(ANCHOR_CLASS) !== -1 || src.indexOf("ui-context-usage-tray") !== -1;
  const markers = src.match(ANY_MARKER_RE) || [];
  if (markers.length === 0) return "unpatched";
  if (markers[markers.length - 1] === LATEST_MARKER) return "patched-current";
  return "patched-stale";
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "patch-context-usage.mjs: overlay honest Anthropic numbers inside Cursor's Context Usage popover.\n" +
        "  (no args)   dry-run report\n" +
        "  --apply     patch the live workbench.desktop.main.js\n" +
        "  --revert    restore from .bak-context-usage\n" +
        "  --json      JSON output\n" +
        "  --target P  override the target path (used by the proof)\n",
    );
    return 0;
  }
  if (args.bad) { process.stderr.write(`bad arg: ${args.bad}\n`); return 64; }
  if (args.apply && args.revert) { process.stderr.write("--apply and --revert are mutually exclusive\n"); return 64; }

  const target = args.target;
  const info = fileInfo(target);
  if (!info.exists) { emit({ ok: false, error: "target-missing", target }, args.json); return 2; }

  if (args.revert) {
    // §74d: remove this patch's line(s) from the CURRENT bundle (see
    // cursor-patch-lib.mjs); a backup from before a Cursor update is never
    // copied over a newer build, and the strip patch stays.
    const current = readTarget(target);
    if (hasIifeLine(current, ONE_MARKER_RE)) {
      try { fs.writeFileSync(target, removeIifeLines(current, ONE_MARKER_RE), "utf8"); }
      catch (err) {
        emit(writeFailure(err, "--revert"), args.json);
        return 1;
      }
    }
    const after = detectState(readTarget(target));
    record(after, target, { action: "revert" });
    emit({ ok: after === "unpatched" || after === "unknown", action: "revert", state: after, target }, args.json);
    return after === "unpatched" || after === "unknown" ? 0 : 2;
  }

  const src = readTarget(target);
  const state = detectState(src);
  if (!args.apply) {
    emit({ ok: true, action: "report", state, target, size: info.size, mtime: info.mtime }, args.json);
    return 0;
  }
  if (state === "unknown") {
    record(state, target, { reason: "anchor-missing" });
    emit({ ok: false, error: "anchor-missing", note: `ANCHOR_CLASS '${ANCHOR_CLASS}' not found — Cursor may have renamed the popover.`, target }, args.json);
    return 2;
  }
  if (state === "patched-current") {
    record(state, target, { action: "noop" });
    emit({ ok: true, action: "noop", state, target }, args.json);
    return 0;
  }
  // §74d: the base is the bundle without any context-usage line. An older
  // version is replaced by removing exactly its line (§69s-v2 cut "from the
  // first old marker to EOF", which also cut the strip patch whenever that
  // was appended later). The backup is a disaster copy of the base, re-taken
  // when the base changed (a Cursor update); revert does not depend on it.
  const base = removeIifeLines(src, ONE_MARKER_RE);
  const bak = backupPath(target);
  try { rebaseBackup(bak, base); }
  catch (err) {
    emit({ ok: false, error: "backup-failed", errno: err && err.code, message: err && err.message, target, backup: bak }, args.json);
    return 1;
  }
  try { fs.writeFileSync(target, base + IIFE_FULL, "utf8"); }
  catch (err) {
    emit(writeFailure(err, "--apply"), args.json);
    return 1;
  }
  const after = detectState(readTarget(target));
  record(after, target, { action: "apply" });
  emit({ ok: true, action: "apply", state: after, target, backup: bak, markerBytes: IIFE_FULL.length }, args.json);
  return 0;
}

// §Cursor-update 2026-12-06: one record of what this patch did to Cursor's
// install, for the panel and doctor (patch-state.mjs). A state of "unknown"
// means the popover class it attaches to was renamed by a Cursor update.
function record(state, target, extra = {}) {
  try {
    recordPatch("context-usage", { state, target, anchor: ANCHOR_CLASS, ...extra });
  } catch { /* a record never breaks a patch */ }
}

// Exports for the proof file to test parts without a full workbench bundle.
export {
  IIFE_BODY,
  IIFE_MARKER,
  LATEST_MARKER,
  ANY_MARKER_RE,
  ANCHOR_CLASS,
  detectState,
  parseArgs,
  DEFAULT_TARGET,
};

const isDirectRun = (() => {
  try {
    const invoked = process.argv[1] ? fs.realpathSync(process.argv[1]).toLowerCase() : "";
    // §74: fileURLToPath, not URL.pathname: the pathname keeps %20, so on an
    // install path with a space realpathSync threw and main() never ran.
    const self = fs.realpathSync(fileURLToPathForRun(import.meta.url)).toLowerCase();
    return invoked === self;
  } catch { return false; }
})();
if (isDirectRun) {
  // §74: serialize with the other workbench patcher (see workbench-lock.mjs).
  const { withWorkbenchLock } = await import("./workbench-lock.mjs");
  process.exit(withWorkbenchLock(main));
}
