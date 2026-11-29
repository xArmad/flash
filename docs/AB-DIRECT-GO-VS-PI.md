# Direct OpenCode Go vs Pi: audit and A/B

**Date:** 2026-11-12
**Question:** Is Pi required for OpenCode Go, what does Pi actually supply, and can the vendored `cursor-byok` direct provider path replace it without losing Cursor-native tool quality?

## Update 2026-11-13 04:20Z — multi-turn native off/on/Pi run, per-turn timings

**One invocation, three arms.** Native passes-off, native passes-on, and the real 21-tool Pi worker each ran the same six-turn code fixture from a clean directory. The fixture starts with failing tests for `percentOf`, `roundCurrency`, `clamp`, `slugify`, `range`, and `average`; each turn fixes one and runs `node test.js`. Turn 3 and turn 5 also run a real 48K-character Shell report and require the exact `TARGET-CODE-E7` token at its tail in `answer.txt`. This is a code/test task, not marker replies. All three arms completed 6/6 turns, passed the final test suite, and produced the exact answer.

**Budget.** Model context 24K; compaction trigger 18K; recent tail 6K; six user turns. Native `/byok` has no automatic compactor, so the harness compacts its transcript at the same trigger with a deterministic summary. Pi uses its real compactor with `reserveTokens=982000`, which triggers at the same 18K. The native arms expose 20 Cursor tools; Pi exposes the production 21-tool allowlist. This is a route-level comparison, not an identical prompt.

### Native passes off

| Turn | Task | Seconds | Prompt | Completion | Cache read | Tools | Provider calls | Compacted before |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `percentOf` | 52.2 | 133,849 | 3,076 | 51,840 | 12 | 9 | no |
| 2 | `roundCurrency` | 72.3 | 130,063 | 5,271 | 60,416 | 6 | 6 | no |
| 3 | `clamp` + 48K report | 59.2 | 156,988 | 2,492 | 110,976 | 8 | 8 | yes |
| 4 | `slugify` | 26.7 | 82,823 | 1,516 | 66,816 | 5 | 5 | yes |
| 5 | `range` + report recheck | 43.3 | 156,246 | 2,928 | 122,368 | 9 | 8 | no |
| 6 | `average` + final | 31.3 | 109,363 | 1,251 | 84,992 | 6 | 6 | yes |

**Setup 0.9 s; turns 285.0 s; totals 769,332 prompt / 16,534 completion, 497,408 cache read, 46 tool calls, 42 provider calls, 3 compactions.**

### Native passes on

| Turn | Task | Seconds | Prompt | Completion | Cache read | Tools | Provider calls | Compacted before |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | `percentOf` | 18.4 | 64,025 | 885 | 48,512 | 5 | 5 | no |
| 2 | `roundCurrency` | 45.5 | 93,834 | 2,802 | 63,488 | 5 | 6 | no |
| 3 | `clamp` + 48K report | 49.6 | 117,905 | 3,023 | 67,840 | 9 | 6 | no |
| 4 | `slugify` | 24.8 | 100,488 | 1,617 | 75,776 | 6 | 6 | yes |
| 5 | `range` + report recheck | 27.7 | 77,673 | 1,827 | 58,880 | 4 | 4 | no |
| 6 | `average` + final | 24.4 | 98,252 | 945 | 73,984 | 7 | 6 | yes |

**Setup 0.9 s; turns 190.4 s; totals 552,177 prompt / 11,099 completion, 388,480 cache read, 36 tool calls, 33 provider calls, 2 compactions.**

### Pi, 21-tool route

| Turn | Task | Seconds | Prompt | Completion | Cache read | Tools |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | `percentOf` | 19.8 | 44,614 | 800 | 35,072 | 4 |
| 2 | `roundCurrency` | 15.4 | 37,850 | 909 | 36,480 | 4 |
| 3 | `clamp` + 48K report | 54.6 | 113,981 | 3,801 | 109,056 | 7 |
| 4 | `slugify` | 37.5 | 87,828 | 2,240 | 74,368 | 4 |
| 5 | `range` + report recheck | 72.4 | 92,665 | 5,635 | 67,712 | 4 |
| 6 | `average` + final | 36.0 | 119,389 | 3,266 | 114,304 | 5 |

**Setup 0.2 s; turns 235.7 s; totals 496,327 prompt / 16,651 completion, 436,992 cache read, 28 tool calls, 35 provider calls, 4 compactions.**

### Comparison

- **Enabled native vs disabled native:** prompt **769,332 → 552,177 (-28.2%)**, completion **16,534 → 11,099 (-32.9%)**, turn time **285.0 → 190.4 s (-33.2%)**, provider calls **42 → 33**, tool calls **46 → 36**, compactions **3 → 2**. The 48K Shell result’s 16K tail cap and repeated-context dedupe are the visible savers. Both passed.
- **Enabled native vs Pi:** prompt **552,177 vs 496,327 (+11.3%)**, completion **11,099 vs 16,651 (-33.3%)**, turn time **190.4 vs 235.7 s (-19.2%)**, provider calls **33 vs 35**, tool calls **36 vs 28**, compactions **2 vs 4**. Native was cheaper in output and faster here, but still carried more prompt tokens than Pi.
- **Disabled native vs Pi:** prompt **769,332 vs 496,327 (+55.0%)**, completion **16,534 vs 16,651 (-0.7%)**, turn time **285.0 vs 235.7 s (+20.9%)**, provider calls **42 vs 35**, tool calls **46 vs 28**. Turning the passes off clearly loses the context/cost comparison.

The enabled arm is the only native arm that is competitive with Pi on this task, and it wins on completion tokens and wall time in this run. That is not a statistical result: each arm ran once, and model tool-choice varies. Setup is reported separately from turns; native setup includes starting the isolated server and creating the model, Pi setup includes starting the real worker.

The Pi arm still uses the local Cursor-tool stand-in rather than a live Cursor session; Pi’s worker, bridge extension, exact 21-tool allowlist and Go provider are real. The native arms use real local file/Shell tools; their context compactor is the harness at the same 18K trigger because `/byok` has no engine compactor. No live slot or chat was reloaded.

## Update 2026-11-13 02:50Z — isolated long-context A/B with the passes actually off

This run used **one debug `cursor-server.exe` binary from the current source** and two isolated processes on fresh databases and random ports. The only difference was `CURSOR_BYOK_DISABLE_QUALITY_PASSES=1` in the baseline, which skips the native operating contract (`compiler.rs`) and the `/byok` context/result shaping (`direct.rs`). The enabled process ran both. No live engine or chat was touched.

**Task.** Six Bidi turns on a 24K-token model; each turn runs a real Shell command that prints 40K characters and then must return an exact marker. The enabled and baseline processes each ran all six turns; the native proof asserts every marker and completion. The same proof also sent a real 55K Shell result through `/byok/v1/chat/completions` in each process, with the native forwarder shaping it only in the enabled process.

| Arm | Turns | Provider calls | Shell calls | Compactions | Input tokens | Output tokens | Cache read | Wall | Direct 55K prompt | Direct result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Native, passes off | 6/6 | 14 | 7 | 1 (turn 4) | 199,509 | 1,422 | 165,248 | 104.8 s | 15,671 | pass |
| Native, passes on | 6/6 | 16 | 8 | 2 (turns 3, 5) | 239,295 | 1,897 | 194,688 | 77.5 s | 4,789 | pass |
| Pi, 21 tools | 6/6 | 15 | 6 | 3 | 203,827 | 4,782 | 139,648 | 89.3 s | n/a | n/a |

**What the numbers mean.** The native **result/context** pass is a real win: the same 55K Shell result costs 15,671 prompt tokens when disabled and 4,789 when enabled, a **69% reduction**, with the exact tail code in both cases. The **operating contract** is not free: with it enabled, the same six-turn native session used **39,786 more input tokens** (239,295 versus 199,509) and one more provider call, because the 9.9K contract is carried in each request and pushed compaction one turn earlier. Correctness stayed 6/6. Against the real 21-tool Pi worker, enabled native used **16 provider calls versus 15**, **239,295 versus 203,827 input tokens**, **1,897 versus 4,782 output tokens**, and finished in **77.5 s versus 89.3 s** wall; both passed 6/6 and all three routes compacted. This is a cost trade, not a quality win on this fixture.

**Limits.** The native six-turn session is the Bidi route, so it exercises the native prompt/contract and engine compaction, not `/byok`'s result shaper; the separate `/byok` long result exercises the actual shaper. Pi's system prompt and 21 tools differ from the native 20-tool surface, so this is a route-level comparison, not an identical-prompt experiment. The visible marker task tests correctness, not broad coding quality. Wall times include each harness's own setup and direct/compaction work and are not a like-for-like service benchmark.

## Update 2026-11-12 15:40Z — real 21-tool Pi vs native direct, and a live Cursor proof

The four-tool A/B below was too small: it skipped the 21-tool model surface, the bridge's result shaping, and Cursor's native tool names. This rerun uses both real surfaces.

**Arms.** Pi ran with exactly `FLASH_TOOL_ALLOWLIST` (21 tools), the real `bridge/pi-cursor-bridge.ts`, and a per-run local bridge server that returns the raw results Cursor would return, so the bridge's own read/edit/shell envelopes ran. The native arm used `cursor-byok`'s agent prompt and the 20 tools in `prompt/cursor/modes/agent.json`; `GenerateImage` is omitted because the compiler removes it when the model does not advertise image support. The names are the native `Shell`, `Read`, `Write`, `StrReplace`, `Grep`, `Glob`, `Delete`, etc. Both arms used the same model, fixture, and task.

| Run | Direct native (20 tools) | Pi bridge (21 tools) |
| --- | --- | --- |
| 1 | pass; 9 calls; 12.4 s | pass; 4 calls; 11.8 s |
| 2 | pass; 9 calls; 14.6 s | pass; 4 calls; 17.8 s |
| 3 | pass; 4 calls; 10.8 s | pass; 4 calls; 22.1 s |

Both passed **3/3**, fixed both defects, and left the test unchanged. The native arm was faster in two of three runs and lower in total time (37.8 s versus 51.7 s); Pi won the first run by 0.6 s. One trial was discarded before this table because the fixture's test still expected `total()` to return the string `"5.00"`; the direct arm correctly stopped on that contradiction, Pi's pass on that contradictory fixture was not evidence of a correct fix. The assertion was corrected to expect numbers and the comparison was rerun. That first run was a fixture bug, not a quality result.

**Wiring landed in `cursor-byok`.**

- `config.rs` adds `is_opencode_go_url` and `ensure_opencode_go_session_header`; the normal provider path now fills `x-opencode-session` from the stable `invocation.conversation_id` when the model did not configure one. An explicit model header still wins.
- `api/byok/direct.rs` derives the conversation from `x-reversecursor-session`, `x-opencode-session`, another conversation header, or the JSON body; the random call id is only the fallback. It uses that id for custom headers and for `x-opencode-session`.
- `provider/openai_chat.rs` now appends the Pi picker suffix `[context=…,reasoning=…]` only when `provider_owns_context` is true. A real upstream gets the bare model id; Go returned HTTP 400 "Model is unavailable" on the decorated name.
- `bridge/pi-stable-rules.md` states the native aliases (`read`=`Read`, `write`=`Write`, `edit`=`StrReplace`, `bash`=`Shell`, `grep`=`Grep`, `glob`=`Glob`), so a prompt cannot call the wrong name for the route.

**Real Cursor proof.** `bridge/_proof_cursor_go_direct.mjs` starts an isolated debug `cursor-server.exe` on a copied database and drives actual Cursor BidiAppend/RunSSE. It creates a Go model row with `custom_headers_enabled: false`, so the automatic header is what is tested. Three turns used one conversation id:

1. text marker: 20 tools, stable header, HTTP 200;
2. second text marker: same header and conversation;
3. a real `Shell` exec: the proof executed the command, sent the streamed stdout and exit back over Bidi, and the model completed with the tool output. That turn made two provider calls and again saw 20 tools.

The proof asserts both calls' recorded headers have `x-opencode-session` equal to the conversation id, the wire model is the bare `deepseek-v4.1-flash`, and the native names are present. It does not print the key. This was an isolated source build when §110 ran; the live swap landed in the §111 update below.

**Conclusion.** On this fixture the native route has no quality regression and is faster. The lifecycle gates below now exercise the engine's own compaction and checkpoint path; this is not a claim that every long-session workload is identical to Pi.

## Update 2026-11-12 16:20Z — lifecycle gates, not just short turns

`bridge/_proof_cursor_go_direct.mjs` now runs four gates against an isolated debug `cursor-server.exe` and a copied database, using real Cursor BidiAppend/RunSSE and OpenCode Go. The final run passed all four in one process (STATUS:0; run output was not committed):

| Gate | Result |
| --- | --- |
| Baseline / stable session | Three turns on one conversation id; every request had the native tool set and the same `x-opencode-session`; bare wire model id; HTTP 200. |
| Multi-file repair | Repaired `a.js` and `b.js`; the fixture's test passed without editing the test; driver calls returned tool results and the turn completed. |
| Forced compaction | Calls used tool counts `20,0,20,20`. The summary call had zero tools; the next request contained `<conversation_summary>`; the turn continued with the native 20-tool set. |
| Earlier-checkpoint revert | Reverted to a 556-byte checkpoint; the discarded turn was absent from the resulting history and the file was restored; the continued turn answered correctly. |

The proof asserts every request had the stable session header and native tool names, and does not print the API key. `PROOF_COMPACT_ONLY=1` also passed separately. The full offline suite passed **118/118** (exit 0; run output was not committed).

**Live replacement is deployed.** After stopping the supervisor and engine and verifying that `:54370` and `:55613` were both free, the new debug build (`44FA7F3CBFE8A4D1DD81298623D223EFBA4F9614CC117E097C1E2BA08BD8E014`) bound both ports under one process; the supervisor then adopted that engine. Health on `:55613` is 204, the model API is 200, and a Cursor-host request through the `:54370` proxy reached the backend (the test request returned HTTP 400 from the local route, not a proxy 502). Earlier attempts had not established the clean-port precondition and did not expose the proxy; this one did.

**Live proof on the swapped engine.** `PROOF_LIVE_PORT=55613 node bridge/_proof_cursor_go_direct.mjs` passed with exit 0 against the live database and engine. Three turns used one conversation id; all four provider requests carried the same `x-opencode-session` header and the same 20 native tools, the wire model was the bare `deepseek-v4.1-flash`, and Go returned HTTP 200. The first two text turns completed with one call each; the third made a native `Shell` call, and its exact stdout `CURSOR-LIVE-TOOL-2026-11-12T23-10-39-644Z` was returned over Bidi in a second provider call. The temporary model row was deleted and `llm_detailed_logging` was restored to `false`. This is a live-engine Bidi proof, not a human Cursor-window click.

## Native port inventory

These are bridge-owned behaviors, not Pi-owned features. Effort is estimated engineering days for one experienced developer, including the listed tests but excluding review and rollout waiting.

| Piece | Native hook | Test / proof | Effort | Status |
| --- | --- | --- | --- | --- |
| Read/Shell envelopes and 32K/200K caps | `NativeForwarder::forward` -> `tool_results::shape_body` | Rust unit tests for Chat, Messages, Responses, idempotence, caps, shell banner/tail | **Done** | `68a6315`; not deployed |
| Refusal strip + repeated-context dedupe | `NativeForwarder::forward` -> `context::shape_body`, before result shaping | Rust tests for Chat, Messages, Responses, idempotence, pointers; isolated Bidi proof | **Done** | `0997a05`; not deployed |
| Shell lossless compaction parity | Same native result shaper | Unit tests: banner, ANSI/CR/repeat compaction, tail cap | **Done** | `68a6315` |
| Operating contract / stable system prompt | `cursor/prompting/compiler.rs` embeds `bridge/pi-stable-rules.md` | Prompt test asserts the contract and Definition of done | **Done** | `0997a05`; not deployed |
| Tool list parity | Native 20-tool Cursor surface; Pi's 21 is a different set, not a superset | A/B and isolated proof already pass with 20; no evidence that copying Pi's list helps | **Deliberately not changed** | Forcing Pi's names would add tools the native executor does not render (e.g. UpdateCurrentStep) |
| Account routing, limits, cooldowns | Native `provider/router.rs`, `config.rs`, model/auth control | Existing offline routing/account tests and isolated failures | **Already native** | No bridge port needed for the Go path |
| Retry/fallback/health/busy | Native `provider/router.rs`, retry/health control | Existing retry/idle/terminal failure tests | **Already native** | No bridge port needed for the Go path |
| Self-gate (read-before-write, shell refusal) | Native `cursor/tools/tool_call_result/gate.rs` | Existing gate/truncation tests | **Already native** | No Pi-only gate to port |
| Native lifecycle matrix (fork/switch/revert/compaction) | Native checkpoint/compaction code + Bidi proof | Four isolated gates and the three-turn live proof | **Partial** | Fork/switch and repeated multi-compaction remain unproven |
| Hot reload / rollout | Desktop engine swap or a restart seam | Swap/rollback test | **Open** | The current engine restart is the operational cost |

**What is actually left.** The quality layer is no longer blocked on a Pi-only implementation: result shaping, refusal stripping, repeated-block dedupe, and the operating contract are native source and tested. The remaining work is proving the combined prompt/context change on long sessions, then the operational swap and rollback. Routing, retry, self-gating, and lifecycle already exist in the native engine; they do not need to be copied from the bridge.

**Decision gate.** The isolated three-turn proof is green, but it is not a quality A/B. Before removing Pi, run a long-context comparison that measures prompt tokens, tool calls, re-reads, time-to-correct-answer, and cache stability with the native build. If that is neutral or better, the live swap is the remaining step; if it regresses, the new prompt/context should be fixed before any removal.

**Still not done.** No deployed-binary swap and no model-quality long-context A/B. The 20-tool surface is unchanged; Pi's 21 names are not a drop-in replacement because some have no native renderer (`UpdateCurrentStep`, `SendFinalSummary`, `Await`, `WriteShellStdin`), while the native list has tools Pi does not. The live proxy is still up on `:54370`; `:55613` health is 204. A Cursor-host request through the proxy reaches upstream (404 from the upstream route), so plain `/health` 502s are the proxy's unsupported non-Cursor path, not a dead route.

**Measured native fixture.** Five repeated 688-char skill blocks (3,440 chars total) reduced to 1,356 chars, a **61% reduction**, with four pointer blocks and the trailing user query intact. This is a deterministic message-local fixture, not a model-quality result.

**Pi-vs-native rerun with the new layer.** `_ab_direct_go_vs_pi.mjs` now gives the native arm the same operating contract and the same result compaction/caps. Three runs per arm, same model and two-bug fixture: both **3/3 green**. Native used **4/4/5 calls** (13 total) versus Pi **4/6/4** (14 total), and finished in **29.3 s** versus **45.0 s**. Native recorded **176,745 prompt + 1,740 completion tokens**; Pi’s harness has no token fields. Native exposed 20 tools, Pi 21. This is a short-task regression check, not the long-session A/B.

**Raw-vs-shaped long result.** `_proof_native_long_context.mjs` sends a 58K unique-line shell result with the expected code on the last line. Both arms returned the exact code **3/3**. The raw arm used **12,793 prompt tokens** and **12.2 s**; the shaped 16K-tail arm used **6,045 tokens** and **6.7 s**, a **53% prompt reduction**. The shaped arm applies the same policy in the harness; this isolates the cap, not the Rust code path, and it is not a Pi A/B.

## Bottom line

Pi is **not** required by OpenCode Go. Go is an API-key provider. Direct calls to its OpenAI-compatible endpoint returned valid text, tool calls, and tool-result continuations. `cursor-byok` already has a raw direct-forwarding path that can carry Cursor's native tools.

On the original four-tool fixture there was no measurable difference; on the corrected 21-tool/native rerun above, both passed 3/3 and the native arm was faster. The engine now also passes forced compaction and earlier-checkpoint revert on the isolated build. The bridge-owned result envelopes/caps, refusal strip, repeated-block dedupe, and operating contract are now native source (`68a6315`, `0997a05`), so they are no longer Pi-only gaps. The native path still uses the 20-tool Cursor surface rather than Pi's different 21-tool list; the isolated proof passes with it. Routing, retry, self-gating, and lifecycle already exist natively. The source build has not been deployed or given a long-context quality A/B yet; the operational swap and that measurement are the remaining decision.

## What Pi supplies that direct Go does not

| Function | Current Pi route | `cursor-byok` direct route |
| --- | --- | --- |
| Provider auth | Pi's provider config and `auth.json` | Model row's API key; no Pi needed |
| Protocol/stream | Pi provider call and event stream | `NativeForwarder` streams the upstream body unchanged |
| Tool-call transport | Pi tool registry; bridge maps Cursor execution back | Cursor's tools/body forwarded unchanged; Cursor executes native tools |
| Model-facing tool list | 21-tool `FLASH_TOOL_ALLOWLIST` | Whatever Cursor sends; no 21-tool filter |
| Result envelopes/caps | Pi bridge and `context-pipeline`: line-numbered reads, capped/parsed shell output, edit/read footers | Native `tool_results::shape_body` ports Read envelopes, Shell banner/tail/compaction, and 32K/200K caps (`68a6315`); not deployed |
| Context hygiene | dedupe, synthetic tool results, scrub-on-revert, compaction | Native `context::shape_body` ports refusal-pair stripping and repeated tagged-block pointers before result shaping (`0997a05`); the Cursor engine owns actual compaction and emits `<conversation_summary>` (proven on the isolated build) |
| Session model | Pi session/newSession/switch/fork, per-chat ledger | Stable Cursor conversation id in `x-opencode-session` and `{{SessionId}}`; random call id only when an external caller supplies no identity; no Pi ledger |
| Revert | Pi session scrub plus Cursor file snapshots | Native Cursor checkpoints are accepted and restored; earlier-checkpoint revert/continue proven on the isolated build |
| Thinking/token budget | Slot chooses thinking and token management | Must map effort and give enough `max_tokens`; low budgets truncate tool arguments |
| Retry/limit/health | Slot handles retries, busy state, account limits | Generic provider timeout; slot behavior not present |

Source references: `cursor-byok/server/src/api/byok/direct.rs` (raw forwarding and custom headers), `cursor-byok/server/src/api/byok/mod.rs` (direct path selection), `cursor-byok/server/src/config.rs` (Pi slot is intentionally not an upstream API), `bridge/agent-profile.mjs` (21 tools), `bridge/pi-cursor-bridge.ts` (registered Cursor tools and result shaping).

## Direct Go facts verified

- Endpoint: `https://opencode.ai/inference/go/openai/v1`; model `deepseek-v4.1-flash`.
- Authentication is an API key (`type: "api_key"`); no Pi session or subscription wrapper is involved.
- Without header `x-opencode-session`, Go returns **HTTP 400**:
  `Request is missing x-opencode-session and cannot be routed efficiently...`
- With `x-opencode-session`, a direct text probe returned **HTTP 200**, the exact marker `DIRECT-GO-OK-20261112`, and usage with `billing_source: "go"`.
- A direct tool call returned `finish_reason: "tool_calls"` with valid arguments; after a tool result, the continuation returned `DIRECT-TOOL-OK-20261112`.
- `thinking: {type:"enabled"}` plus `reasoning_effort:"high"` was accepted.
- At `max_tokens: 64`, a direct tool call truncated its JSON arguments and returned `finish_reason: "length"`. At 512+ it succeeded. A direct path must reserve output/reasoning budget; this is a harness responsibility Pi currently handles.
- No token or key value is recorded here.

## A/B method

`bridge/_ab_direct_go_vs_pi.mjs` creates the same temporary cart fixture for each arm:

- one test with two failures: discount applied before tax, and `formatUSD` not fixed to two decimals;
- same model (`deepseek-v4.1-flash`), same rules (`bridge/pi-stable-rules.md`), same task, same four basic tools (`read`, `write`, `edit`, `bash`);
- direct arm: local loop against the Go endpoint; Pi arm: real `RpcClient` and the existing Pi extension path;
- test is run after the arm stops; the test file is not editable through the provided tools.

One pilot run was discarded: the first direct harness ran commands without PowerShell, so the model correctly reported a broken shell and never reached a fair comparison. That was a harness bug, not a model-quality result. The direct `bash` tool now uses `powershell.exe`, matching the Pi arm's Windows shell.

## Results (three runs per arm)

| Run | Direct | Pi |
| --- | --- | --- |
| 1 | pass; 8 tool calls; 35.5 s; 29,236 prompt + 978 completion tokens | pass; 8 tool calls; 36.2 s; 27,503-byte session |
| 2 | pass; 9 tool calls; 28.9 s; 26,101 prompt + 1,252 completion tokens | pass; 9 tool calls; 23.0 s; 30,264-byte session |
| 3 | pass; 7 tool calls; 31.1 s; 21,637 prompt + 1,330 completion tokens | pass; 7 tool calls; 38.7 s; 26,901-byte session |

Both arms found and fixed both defects and left the test untouched. Direct was slightly faster in two of three runs and slightly slower in one. Pi has no token-usage fields in this harness, so session bytes are not a token comparison.

**Quality conclusion:** no measurable difference on this fixture. This is a small greenfield repair, not the long-session, revert-heavy, large-context work where Pi's harness matters. It is not evidence that direct Go is equal on those workloads.

## What it would take to run Go directly with Cursor-native tools

### 1. Provider proof (small)

**Done in this change.** A `cursor-byok` model row for `deepseek-v4.1-flash` uses the Go base URL and API key. The normal path fills `x-opencode-session` from the stable Cursor conversation id, and `direct.rs` preserves a supplied conversation id instead of the random call id. The real Cursor Bidi proof above exercises both a text turn and a native `Shell` turn.

### 2. Quality parity (the substantial part)

Port the parts of the Pi layer that actually shape model behavior into `cursor-byok` (or a thin Rust middleware), not into Cursor:

- inject `pi-stable-rules` as the system prompt;
- filter the model-facing tool list to the 21-tool allowlist;
- **done for the rules:** `pi-stable-rules.md` now names both the Pi and native forms; the native prompt already uses `Shell`/`Read`/`Write`/`StrReplace`. The A/B and Cursor proof call the native names;
- **done in source for read/shell:** the native result shapes and caps are in `tool_results.rs` (`68a6315`), pending deployment and a long-context A/B;
- port dedupe, synthetic tool-result handling, and the context pipeline's truncation rules;
- map Cursor effort/thinking to Go's `reasoning_effort`/`thinking` fields and reserve enough `max_tokens` for tool-call JSON.

This is what preserves quality. Provider forwarding alone preserves protocol, not behavior.

### 3. Session, compaction, and revert

Pi owns a per-chat ledger. The native engine uses Cursor conversation checkpoints instead; `NativeForwarder` remains a raw forwarder. The isolated proof now covers:

- stable Go session id across turns (routing/caching);
- forced compaction and continuation with `<conversation_summary>`;
- earlier-checkpoint revert, file restore, and continuation;
- a two-file repair.

Still not exhaustively proven: fork/switch behavior and very long multi-compaction sessions. Those are narrower residual risks, not the earlier claim that compaction/revert do not exist.

### 4. Retire the Pi process cleanly

Remove the Pi worker/RPC lifecycle, extension registration, and the slot's Pi-specific health/retry code. Keep the existing 21-tool behavior through the new filter. The Claude route is a separate path and is not changed by this migration.

### 5. Verification gate

Do not call Pi removed on the strength of the cart fixture. Require at least:

- three repeated small-task runs (green for direct);
- a multi-file repair (green in the lifecycle run);
- a long conversation that forces compaction (green in the lifecycle run);
- a revert/continue sequence (green in the lifecycle run);
- a native Cursor run using the real tool catalog, not only the four-tool A/B harness (green isolated; the new binary is now live on both ports).

## Recommendation

Direct Go is technically viable and is not tied to Pi. The vendor path already forwards native tool calls, and the native engine passed the baseline, two-file repair, forced-compaction, and earlier-checkpoint-revert gates on an isolated build. The live binary is on both `:54370` and `:55613`; the new prompt/context/result port is tested in source but not in that live binary. Routing, retry, and self-gating are already native. The remaining decision is a long-context quality A/B and the operational swap, not a missing Pi quality moat.
