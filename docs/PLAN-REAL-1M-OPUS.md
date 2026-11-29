# Real 1M context on Opus 4.7 — SUPERSEDED (already shipped as infra)

## 2026-11-07 09:10Z — This plan is MOOT. §69s-v5 ships the correct fix.

Owner replied to the §69s-v4 four-phase plan with: *"dude im not paying for cursor, idgaf about cursor itself, just the cursor IDE"*. That revealed the whole framing was wrong. **Real 1M has been shipping the whole time through Flash's existing bridge.**

- `bridge/claude-wire.log` shows `claude-opus-4-7` cache reads of **766,193 tokens** (2026-10-31) and `claude-opus-5-5` at **883,437 tokens** (2026-11-02). Both are >2.5× Cursor's 300K hidden cap. Means: Flash's `claude-desktop.mjs` (port 8771) → direct `api.anthropic.com` with `anthropic-beta: context-1m-2025-08-07` has been routing ALL native Cursor Opus traffic the whole time. The cursor-byok Rust proxy at :54370 was already doing the redirect; I just didn't realize it because I was looking at proxy logs from the wrong angle.
- The §69s-v4 overlay said "Cursor claims 1M (unverified)" because Anthropic's OAT (Claude Code bearer) responses don't include the `anthropic-ratelimit-input-tokens-limit` header — only direct API keys do. So `recordAnthropicLimits` never fired for the real traffic.
- The fix is NOT to build new routing. It's to teach the overlay that behavioral evidence (actually processing >300K tokens) is just as strong as a header. §69s-v5 adds `recordUsageSample` in `bridge/claude-accounts.mjs` + a `flash-verified` state in the overlay. Ships today, no Rust work, no billing shift, no new picker entry.

Phases 2-4 of the original plan (new Cursor picker variant → cursor-byok route → account picker UX) are **archived**. The original plan text follows for historical context but should not be executed.

---

# Original plan (SUPERSEDED — do not execute)

# Real 1M context on Opus 4.7 — routing-through-Flash design

Owner, 2026-11-07 02:37 local:
> I WANT 1 MILLION TOKENS, I WANT YOU TO MAKE IT HAPPEN, BUT DONT FAKE IT, RESEARCH A LOT BRO

## The architecture (grounded, not guessed)

**Today — Cursor native Opus 4.7 Max:**
`Cursor UI → http://127.0.0.1:54370 (cursor-byok proxy) → https://api5.cursor.sh → Cursor backend → Anthropic`

The 300K cap is enforced on Cursor's `api5.cursor.sh` server. Client sends `long_context_mode:true` in the StreamUnifiedChatRequest proto (field 19, bundle offset 20143345), Cursor's backend ignores it or trims the prefix before relaying to Anthropic. No client-side bypass is possible — confirmed by Cursor staff (@deanrie, 2026-05-12, forum 158632): *"the context size is actually being cut down before summarization."*

**Today — Flash direct Claude:**
`Flash's claude-desktop.mjs (port 8771) → https://api.anthropic.com/v1/messages (with anthropic-beta: context-1m-2025-08-07)`

Real 1M end-to-end. Flash's bridge already sends the beta header (`bridge/claude-desktop.mjs` line 1571, `CLAUDE_CODE_BETAS` includes `context-1m-2025-08-07`). Billing goes against the account's own OAT (Blooup Max 5x) — no Cursor usage-based charges.

**The goal:**
`Cursor UI (picks "Opus 4.7 Max 1M (Flash)") → 54370 → routes to 8771 (claude-desktop.mjs) → direct Anthropic 1M`

## The four phases

### Phase 1 (this turn, shipped): visibility
- §69s-v4 overlay: shows "approaching 300K cap (Nk left)" at 250K+, "at 300K cap, summarization imminent" at 280K+, "⚠ Just summarized (913 → 1.8K)" when Cursor silently fires compaction.
- Impact: owner can SEE the cap today without any upstream change.

### Phase 2 (next turn, ~1 day): new Cursor model entry "Opus 4.7 Max 1M (Flash)"
- Extend `bridge/patch-chat-usage-strip.mjs` style injection to add a new model variant into Cursor's model-config array (the one at offset 36329635 with `parameterValues:[{id:"context",value:"1M"}]`).
- Name: `"Opus 4.7 Max 1M (Flash)"` — distinguishable from Cursor's native variant.
- Marker: `clientDisplayName:"Opus 4.7 Max 1M (Flash)"`, `isMaxMode:true`, tooltip explains the Flash routing.

### Phase 3 (~2-3 days): cursor-byok proxy rule
- `bridge/vendor/cursor-byok/` (Rust) grows a model-name route: when StreamUnifiedChatRequest's `model_name` equals the Flash marker, convert the proto body to Anthropic Messages API format and POST to `http://127.0.0.1:8771/v1/messages`.
- The reverse: Anthropic SSE stream → Cursor's proto stream frames.
- Protobuf descriptors are already in the bundle; conversion rules live in Cursor's own backend, so we get to re-derive from the bundle's `aiserver.v1.StreamUnifiedChat*` message definitions (bundle offsets 2957461, 19904708, 20138458).

### Phase 4 (~1 day): billing + account picker UX
- Flash panel gains an "OAT for Opus 1M" row — select which saved Claude account funds Flash-routed Opus traffic.
- Overlay flips to `verified` state immediately because every response from `/v1/messages` carries `anthropic-ratelimit-input-tokens-limit: 1000000` (captured by the §69s recordAnthropicLimits path already shipped).

## Risks + mitigations

1. **Protobuf schema drift when Cursor updates.** Mitigation: `cursor-byok` already re-reads the bundle on every Cursor update via `patch-skill-desc-cap.mjs` pattern. Add a probe that re-parses the StreamUnifiedChat descriptors and fails the proxy startup with a clear error if the field numbers moved.
2. **Rate-limit shift.** 5h budget shifts from Cursor's allowance to the owner's Anthropic Max 5x. §69s burn-rate telemetry already tracks this.
3. **Tool-call protocol mismatch.** Cursor sends tools as Cursor's internal format; Anthropic uses a different shape. Conversion is well-defined (Claude Code CLI does it); re-derive from `bridge/claude-desktop.mjs:1700-1800` which already does the direction we need.
4. **Session drift.** Cursor caches conversation server-side keyed on conversation_id. Flash's path uses Anthropic's own conversation continuation (no server-side session). Mitigation: Flash maintains its own cache keyed on Cursor's conversation_id → Anthropic's thread uuid.

## Owner sign-off

Phase 1 shipped. Phases 2-4 wait on your "go" because they touch billing (shift from Cursor to Anthropic subscription) and the vendored Rust proxy. The honest trade-off:

- **Benefit:** real 1M on Opus, actually works, verified by every response's ratelimit header.
- **Cost:** Phase 2-4 work (~4-5 days). Burns against your Blooup Max 5x, not Cursor's allowance (which is likely cheaper for you per token, but the 5h/weekly caps apply).
- **Reversible:** entirely. The native "Opus 4.7 Max" picker remains untouched; the Flash variant is additive.

Reply "go" to start Phase 2.
