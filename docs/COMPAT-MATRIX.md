# Cursor compatibility matrix

Generated from `bridge/compat/matrix.json` by `node bridge/compat/check-matrix.mjs --write-md`. Do not edit by hand. Assessed 2026-10-28.

A cell is **done** only when the surface works (native, bridged, or an honest limit with its reason) and has both an offline and a live proof.

- **deepseek:** 11 of 53 done.
- **claude:** 1 of 53 done.
- **Broken (14):** shell-failure-card.deepseek, shell-failure-card.claude, disguised-tools.deepseek, disguised-tools.claude, task.claude, plugin-stream-timeout.deepseek, plugin-stream-timeout.claude, resend-identity.deepseek, resend-identity.claude, retry-partial.deepseek, retry-partial.claude, limits.claude, key-exposure.deepseek, key-exposure.claude.


## core

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Agent reply text streaming | **done** (offline: _smoke_slot.mjs; live: _canary_live.mjs) | **done** (offline: _proof_claude_route.mjs; live: chat 01a18266) |  |
| Thoughts and the Effort control | **done** (offline: _proof_effort_directive.mjs; live: _proof_wave1.mjs) | **unproven** | Claude effort mapping was probed (_claude_probe_effort_*) but no proof asserts the level reaches the provider. |
| Stop button ends the generation | **bridged** (offline: _proof_abort_honest.mjs) | **bridged** (offline: _proof_s149_claude_stop.mjs) | A chat reply-socket drop is not Stop; §149 aborts the Claude upstream when its caller stops the turn. |

## modes

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Agent mode | **done** (offline: _proof_mode_detect.mjs; live: _canary_live.mjs) | **bridged** (live: chat 01a18266) |  |
| Ask mode blocks mutating tools | **bridged** (offline: _proof_ask_gate.mjs) | **unproven** | The gate is in the slot and is backend-agnostic in code; no proof runs it on a --anthropic session. |
| Plan mode (CreatePlan allowed, edits blocked) | **bridged** (offline: _proof_plan_gate.mjs) | **bridged** (live: chat 01a18266 planned before this agent turn) |  |
| Debug mode note | **bridged** (offline: _proof_mode_detect.mjs) | **unproven** |  |

## tools

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Read, Write, StrReplace/edit, Delete | **done** (offline: _proof_dsh_read.mjs; live: _proof_tools_handoff.mjs) | **bridged** (live: chat 01a18266 (read)) | Write/edit on the Claude route are not yet exercised. |
| Grep, Glob, SembleSearch, SembleFindRelated | **done** (offline: _proof_wave5_tools.mjs; live: _proof_semble_handoff.mjs) | **bridged** (live: chat 01a18266 (grep, glob)) |  |
| Shell, block_until_ms, background shell, WriteShellStdin | **done** (offline: _proof_dsh_shell.mjs; live: _proof_shell_block_ms.mjs) | **bridged** (live: chat 01a18266 (bash)) |  |
| A failed shell or timed-out Ls shows as a failure | **broken** | **broken** | Audit 7: tool_call_result/exec/mod.rs:55, render.rs:333,390 paint them as success. |
| TodoWrite and ReadTodos | **unproven** (offline: _proof_read_todos.mjs) | **bridged** (live: chat 01a18266 ReadTodos returned the saved plan list) | FULL-CURSOR-PORT.md says ReadTodos is an empty local store; this chat got the real list. Reconcile in phase 5. |
| ReadLints, EditNotebook, WebSearch, WebFetch | **done** (offline: _proof_wave9_tools.mjs; live: _proof_wave9b.mjs) | **unproven** |  |
| AskQuestion, CreatePlan, SwitchMode | **bridged** (offline: _proof_wave8_tools.mjs) | **bridged** (live: chat 01a18266 produced the approved plan) |  |
| UpdateCurrentStep | **bridged** (offline: _proof_update_step.mjs) | **bridged** (live: chat 01a18266) |  |
| ApplyPatch | **bridged** (offline: _proof_apply_patch.mjs) | **unproven** |  |
| ReadTodos, ReportBug, BlameByFilePath, CreateGoal, UpdateGoal shown as themselves | **broken** | **broken** | codec/render.rs tool_placeholder paints them as a FetchCloudAgentData card. |
| Reflect, SendFinalSummary, SendToUser, CreateGoal, UpdateGoal, ReportBug | **stub** (offline: _proof_wave25 / _proof_wave26) | **stub** | Local acks. Phase 5 decides real behaviour or honest-limit per tool from Cursor's client code. |
| SetActiveBranch | **stub** (offline: _proof_set_active_branch.mjs) | **stub** |  |
| ApplyAgentDiff, FetchCloudAgentData | **honest-limit** (offline: _proof_apply_agent_diff.mjs) | **honest-limit** | Cursor cloud agents do not exist on Flash; the tools return a plain error. |
| BlameByFilePath runs git blame | **bridged** (offline: _proof_blame.mjs) | **unproven** |  |
| SearchConversations | **bridged** (offline: _proof_search_conversations.mjs) | **unproven** |  |
| GenerateImage | **done** (offline: _proof_generate_image_raster.mjs; live: _proof_red_square.png) | **honest-limit** | No diffusion model on Flash; it paints the description. |

## subagents

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Task starts a subagent on the parent's backend | **bridged** (offline: _proof_task_handoff.mjs) | **broken** (offline: cargo test runtime::a_model_named_on_the_call_wins_over_the_cursor_setting) | flash-slot.log 4864-4867: slot stamped claude-sonnet-5-5, child ran deepseek-v4.1-flash. Fix is in runtime.rs (2026-10-28 03:40) but the running proxy cursor-byok-desktop.exe was built 2026-10-26 21:17. |
| Nested Task, background Task, Await | **bridged** (offline: _proof_await_handoff.mjs) | **unproven** | No per-chat child admission exists on either route (phase 8). |

## mcp

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| GetMcpTools, ListMcpResources, FetchMcpResource | **done** (offline: _proof_list_mcp.mjs; live: _proof_wave5_tools.mjs) | **unproven** |  |
| CallMcpTool on each connected server | **bridged** (offline: _proof_wave9b.mjs) | **unproven** | Not proven against Roblox_Studio, studio-mirror, supabase, github, ScrapeCreators. |
| MCP image results, large results, server and auth errors | **unproven** | **unproven** |  |
| Ask mode blocks CallMcpTool | **bridged** (offline: _proof_ask_mcp_block.mjs) | **unproven** |  |
| Plugin streaming has a timeout and cancel | **broken** | **broken** | Audit 8. |

## browser

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Browser tags and Design Mode selected element reach the prompt | **bridged** (offline: _proof_design_browser.mjs) | **unproven** |  |
| cursor-ide-browser: navigate, snapshot, click, type, tabs, screenshot back as image | **unproven** (offline: _proof_browser_mcp.mjs) | **unproven** | No recorded proof of the model driving the browser on either route. |
| Design Mode pen invoked | **unproven** | **unproven** | Never invoked; the pen is not drawn on the No Repo agents home. |

## images

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Images in the user prompt (data and http URLs) | **done** (offline: _proof_images.mjs; live: _proof_image_http.mjs) | **unproven** |  |
| Images inside tool results | **bridged** (offline: _proof_tool_image.mjs) | **unproven** |  |

## history

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| File revert and unrevert | **bridged** (live: revert-lab STRESS-REPORT.md) | **unproven** |  |
| Chat rewind starts a fresh worker session | **bridged** (offline: _proof_rewind.mjs) | **unproven** (offline: _proof_claude_continue.mjs) | Claude has no website thread since §151; the API carries the history. |
| Summary / compaction keeps the order | **bridged** (offline: _proof_compact_release.mjs) | **unproven** |  |
| A resent or dropped order joins instead of running twice | **bridged** (offline: _proof_retry_join.mjs) | **unproven** |  |
| A resent message keeps one id (not appended twice) | **broken** | **broken** | Audit 6: compile/run.rs:190, break_messages.rs:178,252. |
| A retry does not re-commit partial text | **broken** | **broken** | Audit 5: run/engine.rs + conversation/output.rs:270. |
| Two chats at once stay isolated | **bridged** (offline: _proof_queued_order.mjs) | **unproven** |  |

## accounts

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Hitting a usage limit keeps the chat going and says so | **bridged** (offline: _proof_routing.mjs) | **broken** (live: chat 01a18266 got raw 429 JSON as a reply) | claude-desktop answers 502 with the API's JSON (there is no website fallback since §151). No DeepSeek fallback, reset time (resetsAt) not shown. |
| Follow-ups stay on the right thread | **native** | **n/a** (no website thread since §151; the API carries the history) | Not applicable to DeepSeek (no website thread). |
| Switching accounts never drops DeepSeek's login | **bridged** (offline: _proof_retry_join.mjs) | **bridged** (offline: _proof_claude_accounts.mjs) |  |

## editor

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Cmd-K inline edit | **done** (offline: _proof_cmdk_style.mjs; live: _proof_cmdk_live.mjs) | **unproven** |  |
| Terminal Cmd-K | **bridged** | **unproven** |  |
| Commit message generation | **bridged** (offline: cargo test commit_message) | **unproven** | Empty model id remaps to the first BYOK channel, so it may never use Claude. |
| Rules and @context | **bridged** (offline: _proof_context_rules.mjs) | **bridged** (live: chat 01a18266 followed the user rule) |  |
| Voice dictation | **bridged** (offline: _proof_voice_stt.mjs) | **bridged** (offline: _proof_voice_stt.mjs) | Windows speech recognition; no model involved, so both routes share it. |
| Tab completions | **native** (offline: _proof_tab_public.mjs) | **native** (offline: _proof_tab_public.mjs) | Cursor's own Tab service on purpose. |
| 43 AiService UX paths (titles, features, feedback, tokens) | **stub** (offline: _proof_ux_stubs.json) | **stub** (offline: _proof_ux_stubs.json) |  |

## security

| Surface | deepseek | claude | Note |
| --- | --- | --- | --- |
| Provider keys are not readable from an unauthenticated localhost GET | **broken** | **broken** | Audit 4: control/mod.rs:124, control/models.rs:29. |
