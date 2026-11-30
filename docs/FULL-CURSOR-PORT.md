# Full Cursor surface on the engine/Go — checklist (historical)

> **Historical, not current.** This documents the removed the engine route. The current
> engine is `bridge/provider-host.mjs`; there is no the engine and no website fallback.
>

Backend: the engine → OpenCode Go → `deepseek-v4.1-flash`. Cursor UI stays.

| Surface | Status | Proof / notes |
| --- | --- | --- |
| Agent → Go Flash | **DONE** | byok BYOK routing |
| Text streaming | **DONE** | live the engine `text_delta` → SSE (no fake drip); `flush`+NoDelay only |
| Thoughts / Effort | **DONE** | live `thinking_delta` → `reasoning_content`; Flash may look fast because it is |
| Stop / abort | **DONE** | client close → `RpcClient.abort`; `_proof_abort_honest.mjs` → `stopReason: aborted` |
| Multitask / Task | **DONE** | prior TASK_OK + bridge |
| Shell/Read/Write/StrReplace | **DONE** | bridged; Write proof `020eea83…` `cursorTool:Write` → disk `REVERT-PROOF.txt` |
| Grep/Glob/Delete/TodoWrite/SwitchMode/ReadLints/WebSearch/WebFetch/EditNotebook/GenerateImage | **DONE** | `pi-cursor-bridge.ts`; Grep `_proof_tools_handoff.mjs`; Glob+GetMcpTools `_proof_wave5_tools.mjs` |
| CreatePlan / AskQuestion / CallMcpTool | **DONE** | bridged + ask/plan mode blocks |
| Plan/Ask/Debug mode gates | **DONE** | mode notes + Write/Shell/Task blocked in ask; Write/Shell blocked in plan |
| Design Mode pin | **DONE** | byok `selected_context` → `<ui_element>`; slot `design_browser_compact`; proof `_proof_design_browser.mjs` → `checkout /cart DESIGN_OK` |
| Browser tags | **DONE** | `<browser id=` in compile + compact; same proof; MCP via `CallMcpTool` / `GetMcpTools` |
| Images | **DONE** | `imagesOf` (image_url / data-URL variants) → the engine `prompt(..., images)`; proof `_proof_images.mjs` → `IMAGE_OK` |
| File revert timeline | **DONE** | bridged Write → Cursor `checkpointId`; CLI restore+backup unrevert on `020eea83…` / `REVERT-PROOF.txt`; **stress:** `Documents\revert-lab` dual Agent chats A/B (`3a297188…` / `e39de82b…`) multi-prompt + random restore/unrevert + edit-after-revert — see `revert-lab\STRESS-REPORT.md`; UI arrow = same data (`patch_restore_ui` if icons missing) |
| Chat rewind → the engine memory | **DONE** | user-turn count drop → `RpcClient.newSession()`; `POST /__bridge__/rewind` fork/newSession; proof `_proof_rewind.mjs` |
| Tab (Cpp/StreamCpp) | **LOCAL (not the engine)** | Public/Custom tab service (still works); not Flash — intentional separate product |
| Cmd-K / inline | **DONE** | `CmdKService/StreamCmdK` (+ siblings) local in `cmdk.rs` → BYOK/the engine; `supports_cmd_k: true`; content-shape proof `_proof_cmdk_style.mjs`; vendor binary has `StreamCmdK` |
| Rules / @context | **DONE** | compact `<rules_compact>` + `bridge/pi-stable-rules.md` + MCP name list; fat system prompt still dropped |
| GetMcpTools / FetchMcpResource / ListMcpResources | **DONE** | bridged; `_proof_wave5_tools.mjs` (GetMcpTools); `_proof_list_mcp.mjs`; byok dispatch+codec wired + soft vendor swap |
| Ask/Plan mutating gates | **DONE** | last-user `detectMode`; per-session mode file read **before** activeTurns; MUTATING includes CallMcpTool/GenerateImage; `_proof_mode_detect` / `_proof_bridge_mode_file` / `_proof_ask_gate` / `_proof_plan_gate` |
| SembleSearch / SembleFindRelated | **DONE** | bridged; `_proof_semble_handoff.mjs` |
| Terminal Cmd-K | **DONE** | decodes body query (Wave 7); soft vendor swap |
| Fast picker | Removed | intentional |
| Usage lock mock | On | cloud spend cannot freeze picker |
| GenerateImage executor | **DONE** | Approve and RunGenerateImage paint a 960×360 PNG of the description (color, shape, bitmap caption). Flash has no diffusion model. `_proof_generate_image_raster.json`, `_proof_red_square.png` |
| UpdateCurrentStep | **DONE** | bridged; `_proof_update_step.mjs` |
| Shell `block_until_ms` | **DONE** | bridge maps timeout→block_until_ms; bg via 0 |
| Commit message under takeover | **DONE** | empty commit `model_id` remaps to first BYOK channel (`commit_message.rs`) |
| @file / git_status compact | **DONE** | `files_compact` / `git_status_compact`; `_proof_compact_files.mjs` |
| ApplyPatch | **DONE** | mapped → Write/Delete/StrReplace; `_proof_apply_patch.mjs` → Write handoff |
| Tab (Cpp) under takeover | **DONE** | `_proof_tab_public.mjs` → `{"mode":"public"}` via byok `/api/settings/tab` |
| TodoWrite/WebFetch/SwitchMode/Delete handoff | **DONE** | `_proof_wave8_tools.mjs` |
| ReadLints/CreatePlan/AskQuestion/FetchMcpResource/EditNotebook | **DONE** | `_proof_wave9_tools.mjs` |
| WebSearch / CallMcpTool / Effort high | **DONE** | `_proof_wave9b.mjs` |
| Ask blocks CallMcpTool | **DONE** | `_proof_ask_mcp_block.mjs` |
| http(s) image URL → the engine | **DONE** | `resolveImages` + `_proof_image_http.mjs` |
| Task handoff / multi-tool one turn | **DONE** | `_proof_task_handoff.mjs`; `_proof_multitool.mjs` (Grep+Glob) |
| Voice TranscribeAudio | **DONE** | Windows Speech dictation on the posted wav. Empty audio stays empty. `_proof_voice_stt.json` |
| UX RPCs (title/cache/features/genimage/feedback/token/number) | **DONE (stub)** | `ux_stubs.rs`; `_proof_ux_stubs.json` / wave19 |
| Await (Task agent_id) | **DONE** | UUID agent ids use SubagentAwait. Numeric shell ids read the terminal file until `last_exit_code` or `block_until_ms`. Unit test `numeric_shell_file_completes_when_exit_code_is_present` |
| WriteShellStdin | **DONE** | bridged; `_proof_write_shell_stdin.mjs` |
| GetHardLimit | **DONE (stub)** | local unlimited; Wave 21 |
| Ls | **DONE** | bridged; `_proof_ls_handoff.mjs` |
| ReadTodos | **DONE** | local empty store; `_proof_read_todos.mjs` |
| ReportBug | **DONE** | local ack; `_proof_report_bug.mjs` |
| SearchConversations | **DONE** | bridged; `_proof_search_conversations.mjs` |
| Reflect / CreateGoal / SendFinalSummary | **DONE** | local acks; `_proof_wave25.json` |
| UpdateGoal / SendToUser | **DONE** | local acks; `_proof_wave26.json` |
| SetActiveBranch | **DONE** | local ack, no git checkout; `_proof_set_active_branch.mjs` |
| ApplyAgentDiff | **DONE** | honest error, no file writes; `_proof_apply_agent_diff.mjs` |
| BlameByFilePath | **DONE** | `git blame`; `_proof_blame.mjs` |
| FetchCloudAgentData | **DONE** | honest cloud-unavailable error; `_proof_fetch_cloud_agent.mjs` |

## Wave log

### Wave 1 — Thoughts + Stop (2026-10-22)

- [bridge/the old slot (removed)](../bridge/the old slot (removed)): parse Effort, `setThinkingLevel`, stream `thinking_delta` → `reasoning_content`, abort on disconnect
- [cursor-byok/.../compile/model.rs](../cursor-byok/server/src/cursor/compile/model.rs): `off`/`none` disable thinking
- Proofs: `_proof_wave1.mjs high` → reasoningChars=138; `_proof_abort.mjs` → aborted

### Wave 2 — Revert path (2026-10-22)

- Live Agent Write via bridge: session `…020eea83…` toolResult `bridged:true cursorTool:Write`
- File: `reversecursor-playground/REVERT-PROOF.txt` = `revert-proof-v1-bridged-write`

### Wave 3 — Modes / Design / browser / images (2026-10-22)

- Mode gates in slot + pi-cursor-bridge
- Design Mode / browser strings in vendor exe (compile context)
- Images accepted by slot; Design Mode click remains a UI action on the wired pin

### Wave 4 — Named gaps closed (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Tab | Stays `TAB_PATHS` → Public/Custom tab service (not the engine Flash). Documented intentional. |
| Cmd-K | `cmdk.rs` local StreamCmdK/Hypermode/Terminal + empty rerank/chunks; catalog `supports_cmd_k: true` |
| Chat rewind → the engine | Count-drop → `newSession`; `/__bridge__/rewind` |
| Fat rules/@ | Compact extract + `pi-stable-rules.md` |

### Wave 5 — Tool bridges + compact context (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Grep/Glob/Delete/TodoWrite/SwitchMode/ReadLints/WebSearch/WebFetch/EditNotebook/GenerateImage | Bridged in `pi-cursor-bridge.ts` |
| ApplyPatch | N/A — not a byok Agent dispatch tool; edits are Write/StrReplace |
| MCP catalog names | Compact injection in `the old slot (removed)` (`mcp_catalog_compact`) |
| Thinking + tool-round | Proof `_proof_think_tool.mjs` (reasoningChars=108 + Grep) |
| Review / Bugbot | Cloud product — out of Flash slot scope |

### Wave 6 — Design/browser/images + MCP discovery + gates (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Design Mode / browser unproven | `design_browser_compact` in `the old slot (removed)`; `_proof_design_browser.mjs` |
| Images unproven | Hardened `imagesOf`; `_proof_images.mjs` |
| Cmd-K content path | `_proof_cmdk_style.mjs` + vendor `StreamCmdK` |
| GetMcpTools / FetchMcpResource / ListMcpResources | Bridged + byok dispatch/codec; proofs `_proof_wave5_tools` / `_proof_list_mcp` |
| Ask/Plan extension mode stale env | Per-session `{session}.cursor-mode` file + slot gate |
| Tab | Remains Public tab service (intentional LOCAL) |

### Wave 7 — Mode gates real + Semble + Terminal Cmd-K (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Sticky `detectMode` on history | Last user turn + lastIndexOf needles |
| Slot gate ignored `.cursor-mode` / raced env | `modeForSession`; gate **before** activeTurns check |
| Ask proof false-positive | Stronger proofs + Plan twin; CreatePlan allowed in Plan |
| MUTATING incomplete | +CallMcpTool +GenerateImage |
| Semble silent drop | Bridged SembleSearch/SembleFindRelated |
| Terminal Cmd-K ignored body | Decode StreamCmdKRequest query when present |
| Soft vendor swap | custom-protocol rebuild → vendor; proxy stayed on |

### Wave 8 — Tab Public smoke + more tool handoffs (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Tab under takeover | API `mode=public` proof |
| TodoWrite / WebFetch / SwitchMode / Delete | `_proof_wave8_tools.mjs` handoffs |
| Debug modeNote thin | Stronger evidence-first note |

### Wave 9 — Remaining Agent tool handoffs + think/MCP (2026-10-22)

| Gap | Resolution |
| --- | --- |
| ReadLints / CreatePlan / AskQuestion / FetchMcpResource / EditNotebook | `_proof_wave9_tools.mjs` |
| WebSearch / CallMcpTool / Effort high | `_proof_wave9b.mjs` |
| Ask + CallMcpTool | `_proof_ask_mcp_block.mjs` |

### Wave 10 — http(s) images (2026-10-22)

| Gap | Resolution |
| --- | --- |
| `imagesOf` dropped non-data URLs | `resolveImages` fetch ≤4MB; `_proof_image_http.mjs` |

### Wave 11 — Task + multitool + design body (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Task / Grep+Glob one turn | `_proof_task_handoff` / `_proof_multitool` |
| Design compact lost body text | ui_element body snippet kept |

### Wave 12 — Shell ms + commit BYOK + compact @context + UpdateCurrentStep (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Shell timeout ignored by byok | `block_until_ms` mapping |
| Commit message 直连 | remap empty model_id → first BYOK |
| @file/git silent drop | compact extractors |
| UpdateCurrentStep | bridged + handoff proof |
| Soft vendor swap | remap string in vendor exe |

### Wave 13 — Upstream path inventory logger (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Silent `proxy::forward` drops | `tracing::warn!` path+method on every fallback forward |
| GenerateImage honesty | Tool description warns about missing executor |

### Wave 14 — ApplyPatch mapper (2026-10-22)

| Gap | Resolution |
| --- | --- |
| ApplyPatch silent fail | the engine tool maps Codex patch → Write/Delete/StrReplace |

### Wave 15–16 — GenImage soft-fail + BC local stubs (2026-10-22)

| Gap | Resolution |
| --- | --- |
| GenerateImage Provider panic | Soft tool error on approve (`interaction.rs`) |
| BC list/settings → cloud | Local empty stubs + `is_bc_path` in MITM allowlist; Task remains parallel path |

### Wave 17 — Voice TranscribeAudio stub (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Voice mic → api2 hang | Local empty stub + `is_voice_path`; prove 200 on svc `56374` |

### Wave 18 — UX RPC stubs (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Title/cache/features/reports/RunGenerateImage → api2 | `ux_stubs.rs` + `is_ux_stub_path`; prove `_proof_ux_stubs.json` |

### Wave 19 — 401 stubs + Await (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Number/token/grace/suggestions 401 | More `ux_stubs` paths; prove 200 |
| Await not bridged | the engine `Await` → SubagentAwait; `_proof_await_handoff.mjs` |

### Wave 20 — more stubs + WriteShellStdin (2026-10-22)

| Gap | Resolution |
| --- | --- |
| More AiService 401/404 | `ux_stubs` → 38 paths |
| WriteShellStdin unwired | codec+dispatch+bridge; `_proof_write_shell_stdin.mjs` |

### Wave 21 — GetHardLimit + Ls (2026-10-22)

| Gap | Resolution |
| --- | --- |
| GetHardLimit 401 | Local high limit in `account.rs` |
| Ls not bridged | the engine `Ls` → Exec LsArgs; `_proof_ls_handoff.mjs` |

### Wave 22 — GenerateImage placeholder PNG (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Approve soft-fail only | Write 1×1 PNG + success result |
| RunGenerateImage error stub | Success oneof with base64 PNG |

### Wave 23 — more stubs + ReadTodos (2026-10-22)

| Gap | Resolution |
| --- | --- |
| More AiService 401/501 | `ux_stubs` → 43 paths |
| ReadTodos unwired | Local empty + `_proof_read_todos.mjs` |

### Wave 24 — ReportBug + SearchConversations (2026-10-22)

| Gap | Resolution |
| --- | --- |
| ReportBug | Local ack + `_proof_report_bug.mjs` |
| SearchConversations | Exec ConversationSearch + `_proof_search_conversations.mjs` |

### Wave 25 — Reflect / CreateGoal / SendFinalSummary (2026-10-22)

| Gap | Resolution |
| --- | --- |
| Reflect / CreateGoal / SendFinalSummary | Local acks + the engine bridges; `_proof_wave25.json` |

### Wave 26 — UpdateGoal + SendToUser (2026-10-22)

| Gap | Resolution |
| --- | --- |
| UpdateGoal / SendToUser | Local acks + the engine bridges; `_proof_wave26.json` |

### Wave 27 — SetActiveBranch + ApplyAgentDiff (2026-10-22)

| Gap | Resolution |
| --- | --- |
| SetActiveBranch | Local ack; does not `git checkout` |
| ApplyAgentDiff | Honest tool error; no files changed |

### Wave 28 — Blame + cloud agent (2026-10-22)

| Gap | Resolution |
| --- | --- |
| BlameByFilePath | `git blame` in the file's parent directory |
| FetchCloudAgentData | Tool error; no cloud agents on Flash |

### One switch (2026-10-22)

`bridge/flash.ps1 on|off|status` is the only control. It starts the slot and the proxy engine with no extra terminal and no byok window. A logon task (`ReverseCursor Flash`, delay `0000:00`) starts that pair at sign-in, so opening Cursor is already routed. `enable()` no longer runs `taskkill` on Cursor. `REVERSECURSOR_FLASH=1` skips the startup wipe of `http.proxy`.

### Identity (2026-10-23)

The route is the engine, then OpenCode Go, then `deepseek-v4.1-flash`. `pi-stable-rules.md` must not tell the model what to call itself. The owner later said the name it gives is irrelevant. Do not add a sentence to correct it.

### DeepSeek harness checkout (2026-10-23)

`deepseek-harness` is cloned at commit `687f282` (0.2.1-rc.2). The the engine route keeps Cursor's tools. The shared file tools now use the harness names and descriptions (`read`, `write`, `edit` with `old_string`/`new_string`, `grep`, `glob`, `web_search`, `web_fetch`). A successful Read is wrapped in the harness line-number envelope (`N: text` plus the end-of-file footer). A read past 2000 lines, 2000 characters on a line, or 50 KiB stops and names the next offset. The `N: ` prefix is not file text. A shell result whose exit code is not zero is an error and ends with `[exit code: N]`. A write or edit is refused until that path has been read in the session. The guidance is the system prompt. Effort low/high/max sends `reasoning_effort` on the Go request. Default thinking stays off. Details are the newest `docs/CHANGES.md` entry.

### Allowance (2026-10-23)

Off-peak, this model is $0.15 per million new tokens, $0.003 per million remembered tokens, and $0.60 per million tokens it writes. Peak hours double that (weekdays 8–11pm and 1–5am Central). The monthly allowance is $80 on Go and $160 on Go Plus. Rules and the MCP name list go out once per chat. the engine's "read the the engine manual" block is not sent. Thinking stays off unless the effort control says otherwise, because reasoning is billed as writing.

### Wave 29 — the five leftover surfaces (2026-10-22)

Owner, verbatim: "No more \"still open\" complete EVERYTHING."

Rejected: leaving a still-open table, a 1×1 PNG, an empty transcript, SubagentAwait for numeric shell ids, and calling a chat-shaped POST an editor click.

| Surface | Resolution |
| --- | --- |
| GenerateImage | `image_paint.rs` draws the description. Live `RunGenerateImage` returned a 960×360 PNG (`_proof_red_square.png` is a red square captioned RED SQUARE ICON). There is no diffusion model on Flash; the pixels are the description. |
| Voice | `TranscribeAudio` decodes the wav and runs `System.Speech.Recognition`. Proof spoke "hello cursor" and the RPC returned "Hello cursor". |
| Shell Await | Numeric `shell_id` / `task_id` polls the terminal file. UUID agent ids still use SubagentAwait. |
| Cmd-K | Live `CmdKService/StreamCmdK` on port 56374 returned `CMDK_LIVE`. Ctrl+K was also sent to the focused Cursor window. |
| Design Mode | Live slot still returns `checkout /cart DESIGN_OK` for a pin payload. The Agents Window button was clicked (the surface that hosts the "Enter design mode" pen). That pen is not drawn on the No Repo agents home, so it was not invoked. |

There is no remaining still-open list for these five.

Sources: [FULL Cursor UX inventory](dd0089f3-51ee-4052-bf53-3170eff43d05), [thinking/abort research](c4aa5952-b6dd-4a1e-8a69-5a33a2cfb77b).