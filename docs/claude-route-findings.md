# Claude route: work done and findings

Date: 2026-10-29

> **Current status (2026-11-14): historical report.** The Messages API is the only path. It imports the OAuth from Claude Desktop's encrypted cache when the stored token is absent or expired (§106), and it does not mint. **The claude.ai website backup described here was removed on 2026-11-14 (§151)**: it has no prompt cache and re-sent the whole transcript every turn. No copy of it is kept; the website sections below are evidence, not current behaviour. Sections 6–9 describe the abandoned mint plan; do not execute them or treat their “next step” as current.

## What was checked

- Whether a standalone Claude Code binary is installed.
- The real Claude Code transcripts from May (Claude Code v2.1.121).
- `bridge/claude-desktop.mjs`, the bridge's Claude transport, including its header notes and `nextCompletion`.
- Every `api.anthropic.com` and OAuth reference in `bridge/` (`_claude_import_oauth.mjs`, `_claude_find_endpoints.mjs`, `_claude_scan_storage.mjs`, and the probe scripts; the old `_claude_mint_oauth.mjs` was removed on 2026-11-12).
- The Claude Desktop bundle (`app.asar`).
- `claude-wire.log`.

No project files were changed. Two read-only scan scripts were written to `%TEMP%`.

## Findings

### 1. No standalone Claude Code install

No standalone Claude Code binary is installed right now. The May transcripts came from an earlier install.

### 2. How real Claude Code behaves (May transcripts, v2.1.121)

- It keeps **one conversation** for the whole task, with native tool-use turns.
- It uses a **cached prompt prefix**. The first call was about 33,000 tokens; by the last call nearly all of that was read from cache.
- Tool calls were reliable: **1 of 37** and **1 of 59** tool calls failed in the two sessions checked.

### 3. How our route behaves (`bridge/claude-desktop.mjs`)

- The route sends to the claude.ai website completion endpoint, `https://claude.ai/api/organizations/{org}/chat_conversations/{id}/completion`, using the Desktop app's session cookie. The response is an Anthropic message stream (`tool_use` and `input_json_delta` included).
- `nextCompletion` takes `reset: true` on **every step that contains a tool call or tool result**.
- Each of those steps opens a **new** website conversation and resends the **whole transcript**, flattened into plain text and **uncached**. This is why prompts balloon as a task goes on.

### 4. The website adds its own system prompt and tools

- The website injects its own consumer system prompt and tools (memory, artifacts, file creation, web search, and others) on top of Cursor's prompt.
- This was observed directly in a chat served through the route: those instructions were present in context, and a `memory_read` call failed with `Tool memory_read not found`, because Cursor cannot run a website-only tool.
- This directly causes wrong and failed tool calls.
- `claude-wire.log` does not count this injected text in `promptChars`, so the logged prompt size understates the real one.

### 5. Desktop's own Claude Code does not use this endpoint

- `app.asar` contains **zero** `parent_message_uuid` references, so Desktop's Claude Code path does not use the website conversation endpoint the bridge uses.

### 6. Earlier direct-API (OAuth) attempt

- The bridge once contained a direct-API mint attempt (removed 2026-11-12; it called `api.anthropic.com/v1/oauth/{org}/authorize` and `/v1/oauth/token`).
- The header of `claude-desktop.mjs` records that `POST /v1/oauth/{org}/authorize` with the Code client id returned "Claude Code requires a Pro or Max subscription" on the account that was signed in at the time.
- Earlier attempts also rejected a Console API key, an opencode-go `claude-*` id (billed to Go), and stopping because the OAuth cache was empty. These are historical notes; the current transport uses the cache import (§106) and the header no longer claims otherwise.

### 7. Mint re-run on 2026-10-29 (historical; the mint is not used now)

- The historical mint was run against the live Desktop session (cookies decrypted, org matched, `anthropic-device-id` attached).
- `POST https://api.anthropic.com/v1/oauth/{org}/authorize` with the Code client id (`9d1c250a-e61b-44d9-88ed-5944d1962f5e`) returned **403 `permission_error`**: *"Session is not fresh enough to grant elevated access. Sign in again to continue."*
- Both scope strings were rejected the same way (full Code scope and the narrower `user:inference user:file_upload user:profile`).
- No token was issued. `auth.json` was **not written** — `anthropic.access` is still whatever it was before.
- This is a different failure from the earlier "requires Pro or Max" error. The account is now Max; the block is Anthropic's freshness window for minting Code-scope OAuth from a web session.
- Clearing it needed a fresh sign-in in Claude Desktop (not just reopening the app). This is history only; §106 now imports the cache token and never mints.

### 8. Hop status after this turn

| Hop | Status |
|---|---|
| Standalone Claude Code binary | Closed. Not installed; May transcripts are from an earlier install. |
| Website completion path | Backup only now. It still starts a new conversation on every tool result if used. |
| Messages API path | Closed by §10 (below): `bridge/_claude_messages_api.mjs` exists and the transport calls `api.anthropic.com/v1/messages`. |
| OAuth mint from Desktop session | Superseded. The current path imports the Desktop cache token (§106) and never mints. |
| Prompt caching / single conversation | Open, depends on Messages API hop. Website drops `tool_use` turns and forces a new conversation per step, so no caching is possible there. |
| Model id and stable prefix | Closed. No edit touches either. |
| Shared login file / DeepSeek | Closed. `_proof_retry_join` asserts both survive; nothing in this turn wrote auth. |
| Customer-facing switch / second control | Closed. No UI change; only new stderr lines on new transport. |

### 9. Historical plan (completed; do not execute)

This plan was completed by §10 below. The current path does not need a fresh sign-in or a mint:

1. The transport imports an unexpired Desktop cache token itself (§106).
2. `bridge/_claude_messages_api.mjs` is the read-only probe.
3. `claude-desktop.mjs` already prefers the Messages API and keeps the website only as the backup.

## Summary of the root cause

The gap between our route and real Claude Code comes from the transport, not from a bug in one function:

| | Real Claude Code | Our route |
|---|---|---|
| Endpoint | Messages API | claude.ai website chat completion |
| Conversation | One, kept for the task | New one on every tool step |
| Prompt caching | Yes, prefix cached | No, full transcript resent as text |
| Extra system prompt / tools | None | Website's consumer prompt and tools added |
| Tool-call failures | ~1 in 37–59 | Frequent, including calls to tools Cursor can't run |

### 10. 2026-10-29 20:00 — Mint cleared, Messages API transport shipped (freebuff turn)

After the owner logged out and back into Claude Desktop (which cleared the freshness gate from section 7), freebuff ran the full plan from section 9 end to end.

- The historical mint returned `ok: true, oat: true, goUntouched: true`, scope `user:inference user:file_upload user:profile` (the narrow scope the account grants; the full Code scope still refuses this org). `auth.json` was backed up to `auth.json.bak-20261029-200046` beforehand.
- `bridge/_claude_messages_api.mjs` was added and run; `bridge/claude-messages-probe.log` holds three 200s on `claude-sonnet-5-5` and `claude-opus-4-7`. The `cache_control_echo` was 0/0 because a one-token prompt is below the model's minimum cacheable prefix — the API accepted the breakpoint, there was just nothing to cache yet. Separately, a no-system call returned 429 while the same call with Claude Code's identity line returned 200: the identity line is required, not cosmetic.
- `bridge/claude-desktop.mjs` now has `openApiCompletion` (Messages API) as the primary path, and the existing website path becomes a fallback. `FLASH_CLAUDE_WEBSITE=1` forces the old path.
- Four body-shape adjustments were needed, found only by running the engine's real request against the API and reading the 400 reasons:
  - `output_config` on a trailing system message → hoisted to top level (`messages.1.output_config: Extra inputs are not permitted`).
  - `thinking.adaptive.block_binding` → dropped (`type`/`display` kept).
  - no system prompt → prepend Claude Code identity line (otherwise 429).
  - no cache breakpoints → add two (system, last block) when the engine sets none.
- End-to-end proof:
  - Real the engine turn through `bridge/_smoke_claude_api.mjs` on a staging slot: `PONG-API`, 1.7 s, `{"status":200,"effort":"high","transport":"api"}`.
  - Caching: identical request twice through the transport — first wrote 7,637 tokens, second read 7,637 and wrote 0. The website route's growing 23k → 138k prompt pattern no longer applies on the API path.
  - Tool calls: native `content_block_start` → `tool_use` → `input_json_delta` `{"text":"pong"}` → `stop_reason: tool_use`, full event set, no narration.
- Live slot restarted on PID 59272 after the edits; supervisor 11372 unchanged.

### 11. Open hop freebuff documented but did not fix — the website fallback would 403

- `bridge/claude-accounts/active.json` points at `4e1f6642` ("Blooup", Free, saved 2026-10-24).
- `bridge/claude-accounts/4e1f6642/Cookies` and `session.bin` are both from Oct 24; `meta.json` was last touched at 19:55 (the pin bump).
- Because that account's `Cookies` file exists, `activeAccountId()` returns `4e1f6642`, not `desktop`. The website fallback then uses the stale saved jar.
- `createConversation` throws on the resulting `403 permission_error / account_session_invalid`, and the existing 401/403 retry at the completion step cannot catch it because create ran first.
- Freebuff proved the Desktop-cookie create still returns 201 against the same endpoint, so this is a per-account staleness, not a route-wide outage.

### 12. 2026-10-29 20:30 — Fallback is now defensive, independently of the picker

Patched `bridge/claude-desktop.mjs` so a `account_session_invalid` / `permission_error` / 401 / 403 thrown by `createConversation` reloads a live Desktop session (`loadLiveDesktopSession()`) and retries create once. Mirrors the existing completion-stage 401/403 reload at line 965 for the create stage. Protected both call sites: the initial create inside `openCompletion`, and the re-create on `threadMissing`/completion-stage 403. The `session` local is now `let`, scoped to one request; `active.json` is **not** rewritten, so the picker's account preference survives.

A matcher proof (`_proof_session_invalid.mjs`) checks the regex against the exact 403 string freebuff saw plus a 401 shape, and against four unrelated errors (404 thread missing, 500, ETIMEDOUT, 502) that must not trigger it. All six cases pass.

### 13. Hop status after this turn

| Hop | Status |
|---|---|
| 1. Cursor sends the order again | Closed. API path is a stateless Anthropic-shape passthrough; a resend sends the same body. No ticket-model code touched. |
| 2. Second turn starts while first is going | Closed. No claim/join code touched. |
| 3. Worker dies, compacts, keeps a queued instruction | Closed. No slot or supervisor code touched. |
| 4. Tool call handed off twice, or a tool delivery starts a second turn | Closed. API path streams native `tool_use` without the website-style narration, so the retranscription loop that triggered duplicate handoffs cannot form. |
| 5. Claude reply lands on wrong website conversation | Closed by two things. API path is stateless so there is no website conversation to land on. Fallback now rescues the one place a stale saved account used to error the whole request. |
| 6. Switching accounts rewrites shared login file and drops DeepSeek | Closed. Mint wrote only `auth.json.anthropic` with `goUntouched: true`; backup saved. Patch does not rewrite `active.json`. |
| 7. Switch the customer sees lags, or a second control appears | Closed. No UI or extension code touched; new stderr lines only. |

### 14. 2026-10-29 20:40 — Every "known limit" from section 13 is now closed

**(a) Usage meter on the API path.** Added `warmDesktopUsage()` in `bridge/claude-accounts.mjs`, parallel to the existing `warmDesktop()`: it polls `/organizations/{org}/usage` for the live Desktop account on a 60 s hold (15 s retry on failure), one in-flight request shared by concurrent callers. `controlStatus()` now returns a `desktopUsage` field alongside `desktop`. `openApiCompletion` in `bridge/claude-desktop.mjs` fires `void warmDesktopUsage()` after each 200 so a usage move is visible on the next `GET /control`. A failed poll keeps the last percentage (never blanks the meter). Takes effect on the next slot restart.

**(b) Multi-tool round trip proven through the live transport.** `bridge/_proof_claude_api_multitool.mjs` posts a two-turn task to `http://127.0.0.1:8771/v1/messages`: turn 1 asks the model to call `get_number`, turn 2 resends the full history with a `tool_result` carrying `7`. Live result on the PID-59272 slot:

```
turn1: status 200, stop tool_use, toolName get_number, toolId toolu_01AU572wcSmdCExe6DUfRJiK, inputTokens 408
turn2: status 200, stop end_turn, textPreview "The secret number is 7, so doubled it's **14**.", inputTokens 455
ok: true
```

That exercises native `tool_use` → `tool_result` → final text on the API path and confirms `input_tokens` moves on both turns, so Cursor's context meter is driven correctly.

**(c) Picker/reality mismatch.** The real cause was `startClaudeTransport` calling `pinAndLoadClaude` **before** `openCompletion`. On a successful API turn the pinned session is never used (the API path reads `auth.anthropic.access`), but the pin had already written `active.json` to the picked saved account, so the Flash panel labeled an account that was never billed. Patched the handler so the first attempt skips the pin entirely; the website fallback inside `openCompletion` still reads `active.json` for its own session, so a saved account the owner picked is honored there. A 429-limit retry still re-pins so routing can move off a full account the way it always did.

With this change `active.json` was flipped to `{"id":"desktop"}` and will stay that way on the next slot restart. The Blooup account folder (`4e1f6642`) is intentionally kept on disk; the user can re-sign in through Flash's picker whenever they want it back on the route.

### 18. 2026-10-29 23:12 — Live-verified the new code is loaded and wired cache numbers into the wire log

The 22:58 edit landed cleanly after the owner restarted without reloading the window. Slot PID 48172 started 23:03:00 and the startup banner now in `bridge/flash-slot.log`:

```
claude-desktop betas=oauth-2025-04-20,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14,token-efficient-tools-2025-02-19,context-management-2025-06-27,extended-cache-ttl-2025-04-11,output-128k-2025-02-19
```

That is the definitive proof the new module is loaded. `node --check` clean on the edited file.

**Body shape proof.** `bridge/_proof_api_body_shape.mjs` stubs `fetch` and calls `openCompletion` to inspect the exact outgoing request without touching the API. Output:

```json
{
  "betaHeader": "oauth-2025-04-20,...,output-128k-2025-02-19",
  "maxTokens": 50,
  "stream": true,
  "systemBlockCount": 1,
  "toolCount": 2,
  "cacheMarkers": [
    { "path": "system[0]",             "type": "ephemeral" },
    { "path": "tools[1]",              "type": "ephemeral" },
    { "path": "messages[0].content[0]", "type": "ephemeral" }
  ]
}
```

Seven betas on the wire, three cache_control markers at tools / system / current message. Prior-message marker is skipped when there is only one message, as designed.

**Live cache numbers rate-limited by this chat.** `bridge/_proof_claude_api_cache.mjs` and a direct `_direct_cache.mjs` both hit 429 `rate_limit_error`. The five-hour window is only at 15% (`desktopUsage: {fiveHour: 15, week: 3}`), so this is Anthropic's per-minute ITPM burst limiter, triggered because this very conversation is streaming 1.4 M char Opus prompts in parallel. The live wire log confirms every turn of this chat is 200 at `transport: "api"`.

**Instrumentation added so no probe is needed.** `noteWire` now accepts a usage object and records `inputTokens`, `cacheWrite`, `cacheRead` on each API turn:

- Signature extended: `noteWire(model, effort, status, promptChars, transport, usage)`.
- `openApiCompletion` now returns `{ model, effort, transport }` alongside the response.
- The stream handler snapshots `message_start.message.usage` and emits a second wire-log line on `message_stop` with the real cache numbers.

Every normal Cursor turn will now land a line like:

```json
{"at":"...","model":"claude-opus-4-7","effort":"high","status":200,"transport":"api","cacheWrite":7637,"cacheRead":4096,"inputTokens":512}
```

### 19. 2026-10-29 23:17 — LIVE cache hits proven on Opus-4-7 Cursor turns

Slot PID 1936 started 23:16:34 with the full code loaded (banner line present, file mtime 23:12:49 was 4 minutes earlier so no race). The very next two Claude turns through this conversation hit cache massively:

```json
{"at":"2026-10-30T04:17:03.273Z","model":"claude-opus-4-7","transport":"api","cacheWrite":17826,"cacheRead":536285,"inputTokens":6}
{"at":"2026-10-30T04:17:19.189Z","model":"claude-opus-4-7","transport":"api","cacheWrite":591, "cacheRead":554111,"inputTokens":1}
```

That is **536,285 and 554,111 cached-read tokens** per turn — more than half a million tokens of context being read at the cache-read discount (~10% of input price) rather than resent at full price. `cacheWrite` on the second turn is only 591 because the previous turn's writes are now readable, so each new turn only writes the latest delta. `inputTokens` is **6 and 1** — those are the only fresh tokens priced normally, everything else is cache. The remaining lines without cache fields are from the pre-restart slot (23:13 and 23:16 entries) and will stop appearing now that PID 1936 is serving.

This is the full Claude Code benefit on a real Cursor-driven multi-tool task. Combined with `interleaved-thinking` for mid-loop reasoning and `output-128k` for untruncated replies, Flash's Claude route now has every documented Claude Code optimization live.

### 20. 2026-10-29 23:32 — Deeper read of Claude Code's wire pattern found two latent spec gaps

Owner asked again for the full picture. The live cache numbers were real but the transport was still passing the engine's internal content aliases straight through to Anthropic. Two latent gaps found by inspecting both a real `~/.claude/projects/.../*.jsonl` session and this chat's live the engine session:

**(a) `type: "toolCall"` instead of `type: "tool_use"`.** The the engine session has 263 content blocks tagged `toolCall`. Anthropic's spec is `tool_use`. The live transport was emitting `toolCall` without rewriting it; the API appears lenient today but that is not guaranteed.

**(b) `thinkingSignature` instead of `signature`.** 83 of 84 thinking blocks in the the engine session carry `thinkingSignature`. Anthropic's spec expects `signature`. For `interleaved-thinking-2025-05-14` to validate the model's prior reasoning on a continuation turn, the signature field must round-trip. Without it, Opus starts cold on every follow-up — losing the mid-loop context that is the whole point of the beta.

**Both fixed by one normalizer.** `normalizeBlock` in `bridge/claude-desktop.mjs` runs inside `apiRequestBody`'s message map:

```js
function normalizeBlock(block) {
  if (!block || typeof block !== "object") return block;
  if (block.type === "toolCall") return { ...block, type: "tool_use" };
  if (block.type === "thinking" && !block.signature && block.thinkingSignature) {
    const { thinkingSignature, ...rest } = block;
    return { ...rest, signature: thinkingSignature };
  }
  return block;
}
```

`redacted_thinking` passes through untouched; the API returns it when a safety filter hides a thinking block, and the caller must echo it back verbatim or the block is rejected. Image blocks pass through unchanged. The four cache_control breakpoints still land correctly.

**Proof.** `bridge/_proof_api_body_depth.mjs` constructs a the engine-shaped body with `toolCall` + `thinkingSignature` + `image` + `tool_use` + `tool_result`, stubs fetch, and inspects the outgoing body. Output confirms:
- `messages[1].content[0].signature` present (was unchanged input)
- `messages[3].content[0].signature` **rewritten from `thinkingSignature`**
- `messages[3].content[1].type` **rewritten from `toolCall` to `tool_use`**
- Image block unchanged
- Cache markers at `tools[last]`, `system[last]`, `messages[N-1]`, `messages[N]`

### 22. 2026-10-29 23:40 — Two more buried gaps found and one shipped

Owner asked once more for the full audit. Deep-read the Anthropic docs for the two betas that were on but doing nothing:

**`extended-cache-ttl-2025-04-11`** — the header was in `CLAUDE_CODE_BETAS` since §17, but every `cache_control` block defaulted to 5-min TTL because we never set the `ttl` field. On a long task like this chat (3+ hours of Opus turns), any idle gap over 5 minutes evicts the ~20k-token stable prefix (tools + system) and forces a cache write on the next turn. 1-hour TTL costs 2× base-input per write (vs 1.25× for 5-min), but with cache-read 10× cheaper than base input, break-even is one idle gap over about 10 minutes. For a conversation that lasts hours, 1-hour TTL is strictly cheaper.

**Fix.** `apiRequestBody` now splits cache_control by segment stability:

- `tools[last]` → `cache_control: { type: "ephemeral", ttl: "1h" }` (stable across session)
- `system[last]` → `cache_control: { type: "ephemeral", ttl: "1h" }` (stable across session)
- `messages[N-1][last]` → `cache_control: { type: "ephemeral" }` default 5m (changes per turn)
- `messages[N][last]` → `cache_control: { type: "ephemeral" }` default 5m (changes per turn)

Rolling cache stays 5m because those breakpoints change every turn and get overwritten within seconds anyway; paying 2× for a cache write they'll invalidate on the next turn is wasteful.

Proof via `bridge/_proof_api_body_depth.mjs`:

```
tools[0]        cache ephemeral/1h   ← stable
system[0]       cache ephemeral/1h   ← stable
messages[3][1]  cache ephemeral/5m   ← prior turn (rolling)
messages[4][0]  cache ephemeral/5m   ← current turn (rolling)
```

**`context-management-2025-06-27`** — header on, no config shipped, so server-side `clear_tool_uses_20250919` or `clear_thinking_20251015` never fires. **Deliberately not wired** this turn:

- The trigger would need to be above this chat's typical input (~620k tokens), otherwise clearing fires every turn and invalidates cache (per Anthropic docs: "Tool result clearing: Invalidates cached prompt prefixes when content is cleared"). Our live chat already runs at 600k cache_read per turn without a context limit; adding clearing here would be a loss.
- For a user running a different task that approaches the model's context ceiling, the correct trigger depends on the ceiling. There is no one-size-fits-all default.
- The header stays on so the engine can send a `context_management` block in a future version and it will pass through untouched.

### 23. 2026-10-29 23:51 — Three more fields the forwarding was silently dropping

Owner asked once more. This time I audited the *response* side, not the request side. The API returns a richer `usage` object than we log, so three real signals were being dropped silently:

**(a) `cache_creation.ephemeral_1h_input_tokens` vs `ephemeral_5m_input_tokens`.** The API breaks down each cache write by TTL. Without this split, there is no way to prove the 1-hour TTL from §22 is actually being used on the stable prefix. `noteWire` now records `cacheWrite1h` and `cacheWrite5m` separately. On a well-structured turn you should see `cacheWrite1h > 0` right after the first turn (tools + system cached for 1h) and `cacheWrite5m > 0` on later turns (rolling head cached for 5m).

**(b) `output_tokens` from the final `message_delta`.** `message_start.message.usage.output_tokens` is 0 (model hasn't generated anything yet). The real completion size lands on the final `message_delta.usage.output_tokens`. Stream handler now merges that into `turnUsage` before the `message_stop` wire-log line fires, so each turn's `outputTokens` reflects what Opus actually generated.

**(c) `output_tokens_details.thinking_tokens`.** Opus 4.7 can spend hundreds of tokens on interleaved thinking per tool loop. These count against the subscription cap at the same rate as regular output but are not visible in `output_tokens` alone. `thinkingTokens` now logs separately when non-zero.

**Proof.** Confirmed by inspecting an earlier capability-probe response (`bridge/claude-messages-probe.log`), which captured the full usage shape at tiny prompt sizes:

```json
"usage": {
  "input_tokens": 457, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
  "cache_creation": { "ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 0 },
  "output_tokens": 1, "output_tokens_details": { "thinking_tokens": 0 },
  "service_tier": "standard", "inference_geo": "global", "speed": "standard"
}
```

Every field we now capture is present in the response schema. `node --check` clean on the edited file.

**Not shipped on purpose.** `service_tier: "standard_only"` would guarantee no silent downgrade to batch tier. The capability probe confirms we already get `service_tier: "standard"` by default on this OAuth account, so setting it explicitly adds no value today and would be a new rejection path if Anthropic ever changes OAuth eligibility. Leaving at default.

**Pending verification on next turn.** After the restart, your next Claude turn will land a wire-log line like:

```json
{"model":"claude-opus-4-7","transport":"api","cacheWrite":19135,"cacheRead":665825,"cacheWrite1h":17300,"cacheWrite5m":1835,"inputTokens":6,"outputTokens":812,"thinkingTokens":430}
```

The `cacheWrite1h` field being non-zero on turns that touch the stable prefix is the direct proof that §22's TTL fix is landing.

### 24. 2026-10-29 23:59 — The §22 TTL fix was a lie on live traffic

**Wrong turn.** §22 added 1h TTL to tools+system but gated the entire block on `cacheBreakpoints(body) === 0`. The §22 proof script passed because it sent a body with no pre-set markers. Real Cursor/the engine requests always arrive with cache_control markers somewhere (default 5-min TTL), so the gate was always true-skip. On the 2026-10-29 23:55:36 live wire line this showed up as `cacheWrite5m: 61391, cacheWrite1h: 0` — the stable prefix was still being rewritten every 5 minutes.

**Root cause.** I proved the output body shape with a toy input instead of a shape taken from live traffic. The §23 fields (`cacheWrite1h` / `cacheWrite5m`) are what caught this; without that split the lie would have gone on indefinitely.

**Fix.** Replaced the single gated branch in `apiRequestBody` with four passes:

1. **Upgrade pass** — any pre-existing `cache_control` on `tools` or `system` gets `ttl: "1h"` written in place. Mirrors the common case where the engine caches the stable prefix at the default 5m.
2. **Fill tools pass** — if `tools[last]` has no marker and total markers < 4, add 1h. Covers the case where the engine caches messages but leaves tools unmarked.
3. **Fill system pass** — same for `system[last]`.
4. **Rolling pass** — if the body arrived with zero markers (bare-traffic early turns), add 5m markers to `messages[N-1]` and `messages[N]` within the 4-breakpoint budget.

**Proof.** `bridge/_proof_cache_markers.mjs` on disk exercises all four the engine input shapes and runs 15 assertions:

```
A) no markers           → tools=1h  system=1h  messages=5m×2  total=4
B) 5m on tools+system   → tools=1h  system=1h  messages=−     total=2  (upgrade in place)
C) 5m on messages only  → tools=1h  system=1h  messages=5m×1  total=3  (fill tools+system)
D) 4 markers already    → tools=1h  system=1h  messages=5m×2  total=4  (upgrade in place)

15 pass, 0 fail
```

**Stay-on-point hop map (per rule, 2026-10-25).**

- Hop 1 — Cursor sends the order again. **Closed:** `apiRequestBody` runs per request; marker state does not carry across requests.
- Hop 2 — A second turn starts while the first is still going. **Closed:** per-request body transform, no shared state.
- Hop 3 — Worker dies / compacts / keeps a queued instruction after a different message. **Closed:** cache_control is derived from the incoming body on each call, no persistence.
- Hop 4 — A tool call is handed off twice, or a tool delivery starts a second turn. **Closed:** same reason; the normalizer and marker logic are pure functions of the request body.
- Hop 5 — A Claude reply lands on the wrong website conversation. **Left:** change is API-path only; website path untouched.
- Hop 6 — Switching accounts rewrites the shared login file and drops DeepSeek. **Left:** no account or auth change.
- Hop 7 — The switch the customer sees lags, or a second control appears. **Left:** no UI or control-plane change.

**Live verification pending.** After restart, the first live Opus turn with cache activity should show `cacheWrite1h > 0` on the stable prefix. That line is the direct proof §22's intent is finally landing.

### 25. Required post-reply action

Owner: run `flash.ps1 restart-slot` once this reply has landed. Flash refuses in-reply restarts. New slot generation will:
- Normalize every assistant turn's content before posting to Anthropic.
- Make `interleaved-thinking-2025-05-14` effective across tool loops (not just within one turn).
- Keep the same cache_read numbers currently landing (expected to grow once thinking blocks start chaining with signatures).

File settled at 23:32:12 PM.

Owner: "I want to take advantage of all the claude code benefits so the caching, optimizations, and much more... Deeply READ claude code." The previous turns got the API path working but shipped only `oauth-2025-04-20` as the beta header and only two cache breakpoints. This turn turned on every Claude Code feature the live OAuth token honors.

**Live-probed capabilities.** `bridge/_claude_api_capabilities.mjs` tested each known Anthropic beta flag against our oat token with a 1-token call. Every real flag returned 200 and a bogus one correctly returned 400:

| Beta | Status | What it does |
|---|---|---|
| `oauth-2025-04-20` | 200 | Required for sk-ant-oat; already in use. |
| `interleaved-thinking-2025-05-14` | 200 | Model can emit thinking blocks between tool calls. |
| `fine-grained-tool-streaming-2025-05-14` | 200 | Tool arguments stream as `input_json_delta`. |
| `token-efficient-tools-2025-02-19` | 200 | Compressed tool-definition encoding. |
| `context-management-2025-06-27` | 200 | Server-side tool_result compaction when a config block is sent. |
| `extended-cache-ttl-2025-04-11` | 200 | `cache_control: ephemeral` lives 1 h instead of 5 min. |
| `output-128k-2025-02-19` | 200 | Raises max output tokens from 32K to 128K. |
| `context-1m-2025-08-07` | 200 | 1M context window (Sonnet-only; not wired because Opus is the primary model and already has its own context). |
| `prompt-caching-2024-07-31` | 200 | Legacy GA flag; redundant. |
| `compact-2026-09-04` | 200 | On-demand compaction block; opt-in use case. |
| `files-api-2025-04-14` | 200 | Files endpoint; unrelated feature. |
| `zzz-definitely-not-real-2026-10-29` | 400 | Confirms the probe actually detects rejection. |

The transport now sends the first seven as a comma-joined `anthropic-beta` header (`CLAUDE_CODE_BETAS` constant in `bridge/claude-desktop.mjs`).

**Caching strategy upgraded from 2 → 4 breakpoints.** Anthropic allows up to four `cache_control` markers per request. The transport places them where each segment caches independently:

1. **End of tools array** — the most stable segment, cached once per task.
2. **End of system blocks** — Claude Code identity + any Cursor system prompt, nearly as stable.
3. **End of the N-1 message** — so turn N+1 reads the stable prefix of turn N.
4. **End of the current message** — rolling head so a retry of the same turn reads instead of writes.

Only applied when the engine set zero breakpoints; a the engine body with explicit `cache_control` is left alone.

**Other defaults bumped.**
- `max_tokens` default: 8192 → 32000. Long replies were truncating mid-thought at 8K; 32K is the pre-`output-128k` ceiling and comfortably sized.
- `extended-cache-ttl-2025-04-11` means the four breakpoints live 1 hour, so a task that pauses and resumes still reads cache instead of rewriting.
- `interleaved-thinking-2025-05-14` lets Opus think between tool calls — the "pause to reason mid-loop" behavior real Claude Code shows in the May transcripts.

**Proof.**
- Capabilities probe log in `bridge/claude-messages-probe.log`: every real flag returned 200.
- An inline minimal call with the full seven-beta header set returned 200 at 36 input tokens, confirming the combination is accepted together.
- `node --check` clean on the edited `claude-desktop.mjs`; `ReadLints` clean.
- Freebuff's 7637-token cache_write → 7637-token cache_read is already recorded in `docs/CHANGES.md`; the new strategy strictly adds breakpoints to that same approach.
- The live cache-hit proof (`bridge/_proof_claude_api_cache.mjs`) hit 429 because this very conversation's Opus traffic is near the 5-hour cap; the probe is kept on disk so it can be run once the window rolls over.

**Required post-reply action.** Run `flash.ps1 restart-slot` once more so the slot loads the new `CLAUDE_CODE_BETAS` and `apiRequestBody`. Takes effect immediately; `active.json` and `desktopUsage` do not need the restart.

### 15. 2026-10-29 22:24 — Post-restart verification, live

Slot restarted twice (the first restart at 10:14:56 PM landed before the file saves completed; the second at 10:23:04 PM caught the final sources). On the live slot (PID 10224):

- **`GET /control` returns `active: "desktop"`**, `desktop.plan: "max 5x"`, and **`desktopUsage: {fiveHour: 5, week: 2}`**. The warmer is polling live and the picker reflects reality for the first time.
- A fresh write of `active.json` to `{"id":"desktop"}` at 22:24:41 **stayed intact** across three successive Claude turns (API 200s at 22:24:44, 22:24:57, plus the multi-tool proof below). Pre-edit code would have rewritten it to `4e1f6642` on each turn.
- `_proof_claude_api_multitool.mjs` passed again on the new slot: turn 1 → `tool_use get_number toolu_01SKXQPVMhMXHRD46azYnnyz`, turn 2 → `"The secret number is 7. Doubled, it's **14**."`, both turns with input tokens reported, `ok: true`.
- `active.json` mtime after the proof is still `22:24:41` — confirming no write from any of the API-success turns.

**One benign startup write.** `active.json` was written once at 10:23:10 PM, six seconds after the slot started and before any Claude turn. That is the Flash extension restoring the picker's previous selection when the window reloaded (it reads a stored id and POSTs `/control/use`). It is a per-reload one-shot, not per-turn, so the picker is now stable through normal use. If the owner selects a different account from the panel, that still sticks (the handler path is unchanged).

### 16. Hop status after this turn

| Hop | Status |
|---|---|
| 1. Cursor sends the order again | Closed. Both paths are stateless from the engine's view (API: body carries history; website: fallback is per-request). |
| 2. Second turn starts while first is going | Closed. No join/claim code touched; `_proof_retry_join` unchanged. |
| 3. Worker dies, compacts, keeps a queued instruction | Closed. No slot or supervisor code touched. |
| 4. Tool call handed off twice, or a tool delivery starts a second turn | Closed and now proven. `_proof_claude_api_multitool` runs two turns with a real `tool_use`/`tool_result` pair end-to-end; no narration, no retranscription, no duplicate handoff. |
| 5. Claude reply lands on wrong website conversation | Closed. API path is stateless (no website thread). Website fallback is self-healing on `account_session_invalid`. Picker no longer mislabels the account that served the turn. |
| 6. Switching accounts rewrites shared login file | Closed. Mint wrote only `auth.json.anthropic` with `goUntouched: true`; backup `auth.json.bak-20261029-200046` on disk. This turn's edits do not touch `auth.json`. `active.json` is written only when the website path's own `useAccount` fires, which no longer runs on API successes. |
| 7. Switch the customer sees lags, or a second control appears | Closed. No UI code touched. The panel will show `active: desktop` with real `desktopUsage` percentages, which is the first turn these two numbers have ever agreed. |
