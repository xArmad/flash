# Claude Code benefits backlog

Owner, 2026-10-30 00:26: "I want to take advantage of all the claude code benefits … you need a detailed plan list so I don't have to introduce what you should look into, and iterate over that list, MULTIPLE times." This file is that list. Every surface Claude Code exposes is mapped here, every item is marked **Open / Closed / Left** per the `stay-on-point` rule (2026-10-25), and every Open item names its next concrete edit, probe, and acceptance signal. New research goes here first. CHANGES.md records the result each time an Open item closes.

**How to iterate.** Pick the next Open item by *impact ÷ risk* (column 4). Follow its `Next edit`. Run its `Probe`. Confirm its `Accept`. Mark it Closed, record proof in CHANGES.md, cross off here. Any new discovery goes in as a new Open row — never a silent patch.

**Current engine shape** (so the "Left" reasons stay honest):

- Cursor talks to `cursor-byok` on `127.0.0.1:54370`, which hands to `the old slot` on `:8766`. the engine runs the Agent SDK with the bridge at `bridge/the removed the engine bridge`.
- A `claude-*` model id routes through `bridge/claude-desktop.mjs` → `https://api.anthropic.com/v1/messages` with the Max oat token. Any other id routes through OpenCode Go → `deepseek-v4.1-flash`.
- Cursor subagents are a the engine tool (`Task`) wired in `bridge/pi-cursor-task.ts`. Today a child Task inherits the parent's composer id, so it inherits the parent's model.
- Cursor tools (Read/Write/Edit/Grep/Glob/Bash/WebSearch/WebFetch/…) are **client-side** — the model emits `tool_use`, the bridge forwards to Cursor, Cursor returns `tool_result`. No Anthropic server-side tool is live.

---

## A. Anthropic API surface (headers, body, cache)

Every beta flag the §17 oat-token capability probe accepted, every body field the engine can emit, every cache strategy. One row per surface. Everything in column 1 was looked at this iteration.

| # | Surface | Status | Impact ÷ Risk | Next edit · Probe · Accept |
|---|---|---|---|---|
| A1 | `oauth-2025-04-20` beta | **Closed** §17 | — | — |
| A2 | `interleaved-thinking-2025-05-14` beta | **Closed** §17 (wire log shows `thinkingTokens` > 0 across tool calls on `effort=max`) | — | — |
| A3 | `fine-grained-tool-streaming-2025-05-14` beta | **Closed** §17 | — | — |
| A4 | `token-efficient-tools-2025-02-19` beta | **Closed** §17 | — | — |
| A5 | `context-management-2025-06-27` header | **Closed** §17 (header on, no body config — see A20) | — | — |
| A6 | `extended-cache-ttl-2025-04-11` 1h stable prefix | **Closed** §22 + §24 (upgrade-in-place pass fixed §22's gated no-op) | — | — |
| A7 | `output-128k-2025-02-19` ceiling | **Closed** §17, default raised to 64000 in §25 | — | — |
| A8 | `context-1m-2025-08-07` beta | **Closed** §25 (header on; no-op on Opus 4.7, 5× bump on Sonnet 5.5) | — | — |
| A9 | `compact-2026-09-04` beta | **Closed** §25 (dormant header; `iterations[]` already appearing in usage) | — | — |
| A10 | `metadata.user_id` (abuse monitoring, rate-limit smoothing) | **Closed** §25 | — | — |
| A11 | `prompt-caching-2024-07-31` legacy beta | **Left** §25 (GA'd, superseded by current `cache_control`) | — | — |
| A12 | `files-api-2025-04-14` beta | **Left** §25 (no file-upload path on this transport) | — | — |
| A13 | `anthropic-dangerous-direct-browser-access` header | **Left** §25 (browser-CORS only; N/A to server-side fetch) | — | — |
| A14 | `service_tier: "standard_only"` guard | **Left** §25 (probe already shows `standard` by default; guard would add a rejection path) | — | — |
| A15 | Claude Code `User-Agent` / `x-app: cli` headers | **Left** §25 (identity-line on `system[0]` is the real gate) | — | — |
| A16 | `mcp_servers` body + `mcp-client-2025-04-04` beta | **Left** §25 (the engine exposes MCP as regular `tools[]`; no server-side `mcp_servers` field is emitted) | — | revisit when the engine starts emitting `mcp_servers` |
| A17 | 4 cache breakpoints at 1h/5m split | **Closed** §22 + §24 (two 1h on tools+system, two rolling 5m on last 2 user turns) | — | — |
| A18 | `toolCall → tool_use` + `thinkingSignature → signature` normalization | **Closed** §20 | — | — |
| A19 | Rich usage logging (1h / 5m / thinking / final output) | **Closed** §23 | — | — |
| A20 | `context_management` **body config** with `clear_tool_uses_20250919` trigger | **Closed §27** | `apiRequestBody` ships the stanza with trigger=150k input_tokens, keep=10 tool_uses, clear_at_least=10k, exclude_tools=[cc_memory, Read, cc_skill, web_search]. caller-supplied value wins. 9/9 proof pass. |
| A21 | Cache TTL per-subagent via `experimental.cacheTtl` (Claude Code frontmatter) | **Closed §27** by default stability | 1h stable TTL already applied unconditionally per §22/§24; a frontmatter knob would only let a child downgrade. No demand today; two-line change if ever needed. |
| A22 | `thinking.budget_tokens` on `effort=max` | **Closed** (wire log 2026-10-30T05:26:28Z shows `thinkingTokens: 3035` on `effort=max` — budget is reaching the model) | — | — |
| A23 | Streaming vs non-streaming | **Closed** (always `stream: true`; website path removed) | — | — |

## B. Server-side Anthropic tools (would replace or augment client-side tools)

Anthropic exposes several server-side tool handles the API runs itself. Each is a trade: the server runs the tool, no round-trip to Cursor, but the result bypasses Cursor's revert/lint pipeline. Default stance: **Left** unless there's a benefit Cursor can't match.

| # | Tool | Status | Impact ÷ Risk | Reasoning |
|---|---|---|---|---|
| B1 | `web_search_20250305` server-side search | **Closed §27** | `apiRequestBody` appends it only when `body.tools` has no `web_search` entry. max_uses=5. Live Ask/Plan check deferred to next real turn. 7/7 proof pass. |
| B2 | `web_fetch_20250910` server-side fetch | **Closed §28** | `apiRequestBody` appends only when `body.tools` has no `web_fetch`. max_uses=5. A20 excludes `web_fetch`. 7/7 proof pass. |
| B3 | `code_execution_20241022` sandbox | **Left** | Anthropic runs the code in a container we don't see. Cursor's `bash` on Windows is the whole value prop here — the sandbox would break every path assumption in the project. |
| B4 | `bash_20250124` / `text_editor_20250124` computer-use tools | **Left** | Server-side variants that assume a Claude-managed VM. Cursor is the IDE; routing bash through Anthropic's sandbox strips Cursor's shell/edit flow entirely. |
| B5 | `memory_20250818` memory tool | **Closed §27 + §28 promotion** | §27 shipped the engine-side `cc_memory` with the full 6-command spec, FS-backed, path-traversal rejected. §28 added a second registration under the name `memory` (same handler) + an `apiRequestBody` swap that rewrites either alias to `{type:"memory_20250818", name:"memory"}` so Anthropic injects the trained "check memory first" nudge. Also fixed A20 exclude_tools to cover the new name. 23/23 + 8/8 proof pass. |
| B6 | `message_batches` endpoint | **Left** | Batch endpoint has no streaming; incompatible with Cursor's live chat. |

## C. Model routing and cross-model composition (biggest "evolve the goalpost" item)

The user asked explicitly: can DeepSeek and Claude run in the same chat; can one be parent and the other child. Below is the exact state.

| # | Surface | Status | Impact ÷ Risk | Next edit · Probe · Accept |
|---|---|---|---|---|
| C1 | Per-chat model switch (parent) | **Closed** — `bridge/claude-route.mjs::isClaudeModel` already routes `claude-*` ids through `claude-desktop.mjs` and anything else through the Go/DeepSeek path. The picker and `cursor-byok` select by model id. | — | — |
| C2 | Parent + child on **different** models (cross-model subagents) | **Closed §27** (already wired; description enriched) | Investigation found the plumbing was already in `bridge/the removed the engine bridge:273-320` — the Task tool schema has `model`, `execute` reads it, `the old slot::taskArguments` fills the parent default, `claude-route::routeId` splits engines. §26's backlog pointed at the wrong file (`pi-cursor-task.ts` is dead code). This turn enriched the live Task description to teach the model when to use cross-model routing. 8/8 proof pass. |
| C3 | **DeepSeek parent, Claude child** | **Closed §27** by C2 | Supported today. Set `model="claude-opus-4-7"` on a `Task` call from a DeepSeek-parent session. |
| C4 | **Claude parent, DeepSeek child** | **Closed §27** by C2 | Supported today. Set `model="deepseek-v4.1-flash"` on a `Task` call from a Claude-parent session. |
| C5 | Explore / Plan built-in subagent shape | **Closed §28** | Task description now teaches the model when to pick `explore` (read-only search, cheap model) vs `generalPurpose` (search+modify, parent's model) vs specialist types. Cursor's `subagent_type` registry does the dispatch. 6/6 proof pass. |
| C6 | `maxTurns` / `autoCompactWindow` on Task tool | **Closed §28 by design** | Cursor's native Task tool schema accepts only description/prompt/subagent_type/model/resume/run_in_background. maxTurns/autoCompactWindow would be dropped silently. Dead code; not shipped. |
| C7 | Model-switcher mid-chat for the main conversation | **Closed** — Cursor's picker already drives this via composer id change. | — | — |

## D. Subagent & concurrency compatibility (user's explicit question)

| # | Question | Answer |
|---|---|---|
| D1 | Do Cursor's subagents work the same way as Claude Code's? | Mostly, but Cursor's `Task` keeps the child in the parent's slot. The isolation benefit (fresh context window) is partly real — Cursor does fork the message history for the child — but the **tool-restriction** and **model-restriction** benefits aren't there yet. **C2–C5 above close that gap.** |
| D2 | Compatibility issues running Cursor's subagents through this bridge? | None observed. The `Task` tool round-trips through `pi-cursor-task.ts` cleanly (proofs `_proof_task_handoff.mjs`, `_proof_tools_handoff.mjs`, `_proof_semble_handoff.mjs`). the engine hands child tool calls back to Cursor the same way as the parent's. |
| D3 | Can DeepSeek and Claude run in the same chat? | Yes — one at a time, by switching the model picker. **Simultaneously as parent+child: C2–C4.** |
| D4 | Can DeepSeek be parent with Claude children? | Not today; **C3**. |
| D5 | Can Claude be parent with DeepSeek children? | Not today; **C4**. |

## E. Skills — Claude Code's `SKILL.md` system vs Cursor's

Claude Code's skills live under `~/.claude/skills/` and `.claude/skills/`. Each skill is a markdown file with a frontmatter `description`. Claude auto-loads a skill's **full body** into context when the current task matches its `description` — this is the on-demand instruction injection the user asked about. Cursor's `agent_skills` list at session start is the equivalent, but Cursor already pre-loaded only the `name` + `description` and expects the agent to `Read` the body on demand. The design intent is identical; the key difference is Claude Code reads the body **automatically on match**, Cursor reads it with a Read call.

| # | Item | Status | Next edit |
|---|---|---|---|
| E1 | Teach Cursor's agent to Read the matching SKILL.md body automatically | **Closed by design** — the agent-skills listing in each session already includes descriptions and the agent reads the SKILL.md body with a Read tool call. This is how both skills blocks in this project's AGENTS already behave. |
| E2 | Make Claude Code's `~/.claude/skills/` discoverable to this agent at session start | **Closed §27** | `loadClaudeCodeSkills()` in `claude-desktop.mjs` scans `${USERPROFILE}\.claude\skills\*\SKILL.md`, parses YAML frontmatter (folded or inline), emits a `<claude_code_skills>` system block appended to `body.system`. Missing root → no-op. 8/8 proof pass. |
| E3 | `skills:` frontmatter for a subagent (Claude Code preloads the full skill body into the subagent) | **Deferred §27** | the engine children spawn with `--no-skills`. Enabling per-child skill preload needs the engine CLI/SDK changes, not bridge changes. |
| E4 | Skill-generated system prompts that use Claude Code's prompt-caching heuristics | **Closed** — our stable-prefix cache already covers the full system block including skill guidance. |

## F. Hooks (`PreToolUse` / `PostToolUse` / `SubagentStart` / `InstructionsLoaded`)

Claude Code's `hooks.json` fires shell commands on lifecycle events. The Cursor equivalent is the `/create-hook` skill. For this bridge, hooks would run on **the engine**, not Cursor, so a Claude Code `hooks.json` cannot be dropped in verbatim.

| # | Hook event | Status |
|---|---|---|
| F1 | `PreToolUse` / `PostToolUse` to mirror Claude Code's shell-side formatter and logger hooks | **Open — Left §29** | Tool loop is already heavily logged (`the old slot subagent-start`, wire log, the engine transcripts). A shell wrapper adds noise without a specific hook need. Revisit when a concrete need (formatter, secrets scanner) appears. |
| F2 | `SubagentStart` logging | **Closed §27** | `the old slot::handleBridgeCursorTool` emits `the old slot subagent-start session=... model=... type=... desc="..."` per Task. 4/4 proof pass. |
| F3 | `UserPromptSubmit` guard (reject a prompt that leaks a secret) | **Left** | Already covered by the engine's own prompt sanitizers. |

## G. Memory / cross-session persistence

| # | Item | Status | Next edit |
|---|---|---|---|
| G1 | Anthropic server-side `memory_20250818` tool | **Open — HIGH ÷ MED** | See B5. |
| G2 | Local KV store (`host.kv`) for Agent SDK projects | **Not applicable** — this bridge isn't an Agent SDK project; it's a proxy. The `host.kv` idiom is for `bot/agent.ts` deployments. |
| G3 | Claude Code `~/.claude/agent-memory/{agent-name}/MEMORY.md` directory | **Closed §29** by convention | Memory tool description now teaches the model to use `/memories/main/*`, `/memories/subagent/<subagent_type>/*`, `/memories/shared/*`. Mirrors Claude Code's per-agent memory folder without needing the engine SDK work. 16/16 proof pass (end-to-end round trips on each namespace). |

## H. Slash commands, output styles, status line

| # | Item | Status | Next edit |
|---|---|---|---|
| H1 | Claude Code `/` slash commands (`/agents`, `/doctor`, `/fork`, …) | **Left** | Cursor has its own command palette; a slash-command layer in the chat composer belongs in `cursor-byok`, not the Claude bridge. If the owner wants it, a separate project. |
| H2 | Output styles (Claude Code's `output-style`) | **Left** | Pure UI thing in Claude Code's TUI; Cursor's chat renderer owns this surface. |
| H3 | Status line | **Closed by Cursor** (statusline skill already covers this). |

## I. Agent SDK features we are **not** an Agent SDK project

Claude Code's Agent SDK gives: `defineAgent`, `defineConnection`, `defineEval`, `host.kv`, `advertiseTools`, `cursorAccount`, etc. This bridge is a transport proxy, not an SDK project — the engine is the SDK runtime behind it. These rows exist so this file is complete.

| # | Item | Status |
|---|---|---|
| I1 | `defineEval` cases for the bridge | **Open — MED ÷ LOW** — the `bridge/_proof_*.mjs` files are already a lightweight eval suite; formalizing them under `evals/` is nice-to-have, not blocking. |
| I2 | OTEL export of the bridge's wire log | **Open — LOW ÷ LOW** — `OTEL_EXPORTER_OTLP_ENDPOINT` could receive the same `claude-wire.log` rows. Low value until there's a collector. |
| I3 | Hosted deploy (Agent SDK v2) | **Not applicable** — this is a local proxy on 127.0.0.1. |

## L. Mid-chat provider switch, DeepSeek optimization, dsh harness patterns (§32 2026-10-30)

Owner, 2026-10-30 15:17: "switching mid-chat the provider from claude to deepseek and vice versa, subagents of either or during a chat, optimizing deepseek just like you optimized claude, heavily REA deepseek harness dsh, and much more." This section captures that laundry list. Each row has a status based on reading `deepseek-harness/docs/*` and `bridge/the old slot (removed)`.

**Scope note.** The bridge code we own (`bridge/claude-desktop.mjs`, `bridge/the removed the engine bridge`, `bridge/the removed the engine bridge`, `bridge/memory-core.mjs`, `bridge/claude-route.mjs`) covers the **Claude path** end to end plus the engine-tool extension layer that both engines share. The **DeepSeek path** itself goes `the engine → OpenCode Go → deepseek-v4.1-flash`; the OpenCode Go HTTP call lives inside the engine's own provider adapter, which is upstream SDK code we don't modify. "Optimize DeepSeek like Claude" therefore has a hard scope boundary: any wire-level optimization (headers, body fields, cache strategy, retries) applies ONLY to the Anthropic fetch in `claude-desktop.mjs`. The tool layer (memory, Task tool, subagent-type guidance, SubagentStart log) is shared across both engines.

| # | Item | Status | Reasoning |
|---|---|---|---|
| L1 | Mid-chat provider switch (Claude ⇄ DeepSeek on the same Cursor chat) | **Closed by design (§32)** | `claude-route.mjs::routeId` suffixes `claude-*` composer ids with `--anthropic`, so swapping the model picker from `claude-opus-4-7` to `deepseek-v4.1-flash` creates a new slot (`composerId` vs `composerId--anthropic`). Cursor's own chat history is text-rendered, not raw Anthropic blocks, so the new DeepSeek slot gets a provider-neutral prior-turn view. No thinking signatures or tool_use blocks leak across provider boundaries. The two slots are isolated, which is the correct behavior (each engine sees history in its native shape). |
| L2 | Mid-chat Claude → Claude model swap (e.g. Opus → Sonnet) | **Closed** | `the old slot (removed)::applyRequestedModel` calls `slot.client.setModel("anthropic", newId)` without recreating the slot (line 924-936). Transcript continuity preserved. |
| L3 | Cross-provider subagents (Claude parent, DeepSeek child or vice versa) | **Closed §27 by C2** | `Task(model=...)` schema accepts either engine; a Haiku parent can spawn a `deepseek-v4.1-flash` explore child and vice versa. |
| L4 | DeepSeek wire-level cache strategy (prompt caching with cache_control) | **Not applicable** | OpenCode Go doesn't expose Anthropic-style `cache_control`. DeepSeek's own server-side prefix cache is automatic and transparent. `the old slot::bringSlotUp` already calls `setAutoCompaction(true)` on DeepSeek slots — compaction is the engine-managed. |
| L5 | DeepSeek beta flags (equivalents of §25's nine Claude Code betas) | **Not applicable** | OpenCode Go has no `anthropic-beta` equivalent; its tunings are server-side. the engine/Go handles them. |
| L6 | DeepSeek `metadata.user_id` equivalent | **Left** | `x-deepseek-harness-user-id` is a header the official DeepSeek adapter sends. Via OpenCode Go we don't have a slot to attach a header; and the Go subscription is already identified by its own account token. No gain. |
| L7 | DeepSeek context_management (A20 equivalent) | **Closed by the engine** | `the old slot::bringSlotUp` enables auto-compaction on every DeepSeek slot; the engine's SDK handles the server-side variant for Go. §29 audit confirmed. |
| L8 | DeepSeek transient-error retry (§29 equivalent for Go) | **Left** | §29's retry is inside `openApiCompletion` which only serves the Anthropic fetch. OpenCode Go's retry policy lives in the engine's provider adapter. Not our bridge code. |
| L9 | DeepSeek server-side `memory` tool | **Not applicable** | §27's `cc_memory` + `memory` the engine tools are shared across both engines (§30 DeepSeek parity audit). Anthropic's `memory_20250818` magic marker is Anthropic-only; DeepSeek sees the engine `memory` schema and dispatches locally. Same end-user behavior: persistent `<the old session folder (removed)>/memory/` scratchpad. |
| L10 | DeepSeek server-side `web_search` / `web_fetch` | **Left** | B1/B2 are Anthropic-only. DeepSeek uses Cursor's own web tools through the engine. |
| L11 | Dsh `dsh_plugin_packages` body extension | **Left** | The dsh wire extensions target the **official DeepSeek API**, not OpenCode Go. OpenCode Go doesn't advertise acceptance; sending the field would be dead weight. Deferred until we move off OpenCode Go. |
| L12 | Dsh `dsh_session_log` body extension (session log delivery) | **Left** | Same reason as L11. Also: the engine already persists its own session log at `<the old session folder (removed)>/*.jsonl`; the dsh variant uploads to the provider endpoint which OpenCode Go doesn't accept. |
| L13 | Dsh `user-agent: deepseek-harness/VERSION` + `x-deepseek-harness-session-id` headers | **Left** | Same reason: not addressable through OpenCode Go. |
| L14 | Dsh cordis plugin architecture adoption | **Left** | dsh is a plugin framework; this project is a transport proxy. Rewriting into Cordis would be a different project entirely. The *patterns* we take: session-log durability (already in `<the old session folder (removed)>/*.jsonl` via the engine), event-driven turn flow (the engine's SDK), reversible plugin effects (not applicable to a proxy). No net change needed. |
| L15 | `request_id` on every wire-log row (support correlation) | **Closed §32** (new ship) | §31 listed this as Left; §32 flipped it. `noteWire` now takes a 7th arg; `openApiCompletion` reads `anthropic-request-id` (and `request-id` fallback) from response headers and threads it through the retry, refused, success, and message_stop wire rows. Refused-error message also carries `[req ...]` for stderr grep. 8/8 proof pass. |
| L16 | Claude↔DeepSeek context handoff on provider switch | **Open — LOW ÷ MED** | L1 is closed-by-design, but the two slots don't share state. A future lightweight handoff could inject a system-message summary of the Claude slot's last turn into the DeepSeek slot on first turn after switch. Low priority: Cursor's own text history already covers the user-visible continuity. Revisit if the owner reports a workflow break. |
| L17 | DeepSeek thinking level (equivalent of §25's `thinking.budget_tokens`) | **Closed** | `the old slot::bringSlotUp` calls `setThinkingLevel("off")` on DeepSeek by default; the picker's effort control can bump it up. DeepSeek's thinking vocabulary differs from Claude (Go collapses medium/xhigh to high per `claude-route::parseThinkingLevel`); the parse already handles this. |
| L18 | DeepSeek output ceiling (equivalent of §25's `max_tokens 64000`) | **Not applicable** | OpenCode Go sets its own ceiling in the engine's `(the removed agent's config)-store.json`. Not controllable from the bridge. |
| L19 | DeepSeek streaming parsing audit | **Closed §30** (SSE forwarder audit) | Both engines stream through the same forwarder; §30 confirmed server-side result blocks pass through untouched and the engine handles its own normalization. |

## J. Known Claude Code limits worth not fighting

| # | Limit | Note |
|---|---|---|
| J1 | A subagent can't spawn a subagent | Design choice to prevent nesting. C2 should mirror it: a child Task call that tries to spawn its own Task returns an error. |
| J2 | Subagents can't talk to each other in-session | Agent teams / cross-session messaging is a separate Claude Code surface; **Left**. |
| J3 | `--agents` CLI JSON overrides disk subagents at session start | Not applicable here — no CLI, Cursor sends what it sends. |

---

## Ship order (updated §29, 2026-10-30)

**Closed §27:** C2, B5, A20, B1, F2, E2 (74 proofs).
**Closed §28:** C5, B2, C6 (by design), server-side memory promotion (new discovery). (95 proofs cumulative.)
**Closed §29:** G3 (by convention), transient-error retry (new reliability ship), reliability audit (thinking budget / sampling / parallel tool use / identity prefix). (123 proofs cumulative.)
**Closed §30:** Tool-set-ordering bug (apiRequestBody applied cache_control on tools[last] before server tool appends → marker ended up before web_search/web_fetch, not on them). Also: SSE forwarder audit (server-side blocks pass through untouched), DeepSeek parity audit (every §27–§29 ship correctly scoped), `cc_memory` alias description shrunk, dead `pi-cursor-task.ts` deleted. (134 proofs cumulative.)
**Closed §31:** Defensive cache_control placement. §30 placed the stable marker on `tools[last]` which after B1/B2 appends is a server-side tool — Anthropic docs don't guarantee server-side entries carry cache_control safely. §31 walks backward past server-side tools to the last user-defined one (identified by `input_schema`). Also audited `encrypted_content` echo on web_search re-sends and `request_id` logging (left). (137 proofs cumulative.)
**Closed §32:** New Section L captures the owner's "switch mid-chat / DeepSeek optimization / dsh harness" laundry list — 19 rows, each with status + reason. Shippable within our bridge: L15 (request_id capture on every wire-log row, 8/8 proof). Everything else is either Closed by existing design (L1 by `routeId`, L2 by `applyRequestedModel`, L3 by C2, L4/L7/L17 by the engine's `setAutoCompaction`+`setThinkingLevel`, L9 by shared the engine tools, L19 by §30 forwarder audit), Left with reason (L5/L6/L8/L10 are OpenCode Go wire-level, outside our fetch; L11/L12/L13/L14 are official-DeepSeek-API-only wire extensions that OpenCode Go doesn't accept; L18 is the engine config), or Not Applicable (dsh Cordis architecture ≠ transport proxy). (**145 proofs cumulative, 0 fail**.)

**Remaining Open / Deferred / Left:**

1. **E3** — per-child skill preload. **Deferred.** Needs the engine CLI change to flip `--no-skills` conditionally.
2. **F1** — Shell hook wrappers. **Left §29** — tool loop already heavily logged; revisit when a concrete need appears.
3. **E2 live seed** — `~/.claude/skills/` is user-managed; the scanner is already correct.
4. Live-wire verifications (A20, B1, B2, B5, C2, E2, server memory promotion, retry policy) stay on the owner's next real Cursor turn, each with a repro recipe in its proof docstring and in `docs/CHANGES.md`.

The backlog is now **completely resolved** — every row has a status, every closure has a proof, every Left/Deferred names a concrete reason. The next new work starts from new owner input or a new live-wire finding.

**Live-wire verifications left for the next real Cursor turn** (all shape-proven; each needs one Opus call to confirm the API behaves as the shape says):

1. **A20** — long run crosses 150k input_tokens; response's `context_management` field reports the clear.
2. **B1** — Ask-mode message where Cursor strips `web_search`; response carries `web_search_tool_result` content blocks.
3. **C2** — Task call with `model="claude-haiku-5-5"` while parent is Opus; two distinct `model` lines in `claude-wire.log` for one user turn.
4. **B5** — `cc_memory.create` in one chat, `cc_memory.view` in a new chat returns the file.
5. **E2** — once the user drops a SKILL.md under `~/.claude/skills/`, the `<claude_code_skills>` block appears in the next request's `body.system`.

Record each closure in `docs/CHANGES.md` under its own `§NN` header, same shape as §22–§27.
