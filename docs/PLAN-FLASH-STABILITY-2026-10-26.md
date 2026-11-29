# Flash stability: research and plan

Owner, 2026-10-26: "STOP GUESSING and RIGOROUSLY RESEARCH AND PLAN, LOOK AT THE ENTIRE CODEBASE AND THE WEB."

Status: research pass. No source file was changed in the turn that wrote this. Every claim below names the code or the live record it came from, and anything still unknown is marked **Unknown** rather than filled in.

---

## 1. Conclusion

The "Planning next moves forever" state is three separate problems that look identical in the window:

1. **The slot has no content-event deadline.** `runTurn` waits on `agent_settled` forever (`bridge/pi-slot.mjs:1078`). Pi's stream consumer is a deadline-less `for await`; the `opencode-go` relay keeps the socket alive with SSE keepalive comments, which reset the only byte timeout. This is the exact failure in `earendil-works/pi#5558`. A one-second upstream stall becomes a permanent hang.
2. **The proxy amplifies one stall into ~40 minutes.** Each forward is bounded at 5 minutes, but a provider failure is retried up to 8 times (`run/model_retry.rs:7`). A child therefore stays "pending" for 8 × 5 minutes before it fails.
3. **A proxy restart leaves the evidence behind.** Two runs from the four stalled children are still `status='running'` in `cursor-byok-v3.db` after the 17:26 restart. `Store::connect` has no reconciliation (`store/sqlite.rs:16`), so a dead run survives as a permanent row and Cursor can keep showing it.

Plus one defect found by an existing test and fixed in the previous turn: refusing a second conversation called `return` from the actor loop (`conversation/runtime.rs:272`), which dropped the first generation and cancelled the first chat's provider call.

The provider itself is also unreliable for this model: `anomalyco/opencode#40479` reports `deepseek-v4-flash` returning only keep-alive pings. A retry cannot fix that; a bounded abort and a visible error can.

---

## 2. Scope and method

Product code measured (excluding `target`, `vendor`, `node_modules`, sessions):

| Tree | Files | Lines |
|---|---:|---:|
| `bridge/` (`.mjs`, `.ts`, `.js`, `.ps1`) | 202 | 19,908 |
| `cursor-byok/server/src` (`.rs`) | 207 | 52,285 |
| `bridge/flash-switch/` | 3 | 300 |

Excluded on purpose: `deepseek-harness/` (reference checkout of the DeepSeek harness), `rea/` (unrelated product), generated/bundled files.

Server modules by size: `cursor` 27,134 lines (98 files), `plugin` 5,438 (16), `store` 4,340 (18), `provider` 2,915 (10), `run` 2,828 (12), `api` 2,706 (12), `control` 2,153 (9), `model` 1,688 (12), `search` 1,373 (7), `local_app` 1,046 (7).

Bridge core: `pi-slot.mjs` 1,763; `pi-cursor-bridge.ts` 1,929; `live-turn.mjs` 492; `claude-accounts.mjs` 421; `go-accounts.mjs` 348; `self-gate.mjs` 250; `flash.ps1` 240; `flash-supervisor.mjs` 182; `claude-route.mjs` 110.

Read or traced end to end this turn: the request path (`api/cursor/handlers.rs` → `conversation/runtime.rs` → `provider/router.rs` → `run/engine.rs` → `run/model_cycle.rs` → `run/model_retry.rs`), the slot (`handleChat`, `runTurn`, `continueAfterTools`, `attachStreamHandlers`, `ensureStarted`, `bringSlotUp`), the bridge (`cursorTool`, `bash`, `Task`), the supervisor, the store open path, the extension, and the live database.

Live commands used: `/health`, `Get-NetTCPConnection`, `Win32_Process`, SQLite reads on `C:\Users\armad\.cursor-byok-v3\cursor-byok.db`, `bridge/flash-deploy.log`, `bridge/flash-slot.log`, session JSONL.

Web read in full: `earendil-works/pi#5558`, `anomalyco/opencode#40479`, `forum.cursor.com/t/planning-next-moves-stuck/143985`, and the upstream project this repo derives from (`leookun/cursor-byok`).

---

## 3. The request path, as it actually is

```
Cursor window
  │  AgentService/RunSSE (Connect)
  ▼
proxy 54370  cursor-byok/server/src/api/cursor/handlers.rs
  │  conversation actor: cursor/conversation/runtime.rs
  │  Append → start_generation → run engine (run/engine.rs)
  ▼
provider/router.rs  ── HTTP POST ──▶ slot 8766
  │  provider stream: 5 min idle per event (config.rs)
  │  retry policy: 8 attempts (run/model_retry.rs)
  ▼
bridge/pi-slot.mjs  handleChat (1234)
  │  ensureStarted (629) → Pi RPC process, one per session
  │  runTurn (1060): prompt → wait for agent_settled (1078)
  ▼
Pi runtime 1.4.0  (@earendil-works/pi-coding-agent)
  │  provider: opencode-go, model deepseek-v4.1-flash
  │  SSE consume: deadline-less for-await, byte idle only
  ▼
https://opencode.ai/zen/go/v1/chat/completions
  │  may answer with keep-alive comments only (opencode#40479)
```

Key locations:

- `bridge/pi-slot.mjs:1030` — `agent_settled` is the only event that sets `turnState.settled`.
- `bridge/pi-slot.mjs:1078` — `while (!turnState.settled && !turn.aborted)` with no deadline.
- `bridge/pi-slot.mjs:1125` — `continueAfterTools` has a 15-minute wall clock, but no inactivity check.
- `bridge/pi-slot.mjs:629` — `ensureStarted` only treats a dead *process* as dead (`workerIsDead`), not a wedged RPC.
- `bridge/pi-slot.mjs:1234` — `handleChat` writes SSE headers before the turn.
- `cursor-byok/server/src/run/engine.rs:258` — model-call cycle loop; `:438` `should_retry`.
- `cursor-byok/server/src/run/model_retry.rs:7` — `MAX_MODEL_RETRIES = 8`.
- `cursor-byok/server/src/provider/router.rs:124` — `next_provider_event(stream, idle_timeout)`.
- `cursor-byok/server/src/config.rs` — idle 5 min, request 60 min.
- `cursor-byok/server/src/store/sqlite.rs:16` — `connect` runs migrations and builds the pool; no run reconciliation.
- `bridge/flash-supervisor.mjs:60` — `slotStdio` now captures slot stderr to `bridge/flash-slot.log`; `:130` `checkSlotHealth`, 3 failed probes → kill.

---

## 4. Incident reconstruction (facts, 2026-10-26)

| Time (local) | Fact | Source |
|---|---|---|
| 16:30:36–43 | Four recon child sessions created (`becadc5c`, `18cd24be`, `fff893ff`, `0b0bde31`) | `bridge/pi-sessions` |
| 16:38:16 | Last child record: a `grep` tool result, then silence | session JSONL tail |
| 16:58:39 | `retry-3` ends: `provider stream idle timeout: no events received for 300 seconds` | `llm_calls` |
| 16:58:44 | `retry-4` created, `http_status = NULL`, `stream_event_count = 0` | `llm_calls` |
| 17:20:48 | Idle-gated deploy starts | `flash-deploy.log` |
| 17:25:59 | Idle window found (31.9 s) | `flash-deploy.log` |
| 17:26:00 | Proxy replaced, hash `2ACFABADA3BACC4F` matches the build | `flash-deploy.log` |
| 17:26:01 | `restart-slot exit=0` | `flash-deploy.log` |
| 17:26:07 | Health on new slot; proxy `77916` | `flash-deploy.log` |
| now | Slot `46260`, proxy `77916`, `/health` revision `13:22:48Z` | live |
| now | Two runs still `running` in the DB (`fff893ff`, `0b0bde31`) | DB |

`POST /__bridge__/rewind` for `fff893ff` returned `{"ok":true,"action":"newSession","cancelled":false}` — the slot held no live turn for that child. The wait was not Cursor waiting on the slot; it was the proxy's retry tail plus orphaned rows.

---

## 5. Root causes and evidence

### R1 — No content-event deadline in the slot. **Confirmed (code + upstream).**

`runTurn` waits for `agent_settled`, and nothing else wakes it out of the loop except a tool call or an abort. `pi#5558` states the mechanism precisely: the relay keeps the socket alive with `: keepalive` comments, the byte-idle timeout resets on every tick, and the provider's `for await` waits forever for a content delta. The installed runtime is `@earendil-works/pi-coding-agent` / `pi-ai` **1.4.0**, and no account settings set `httpIdleTimeoutMs`, so it runs on the 300 s default — which keepalives defeat.

### R2 — The provider itself can hang for this model. **Confirmed (upstream).**

`opencode#40479`: `deepseek-v4-flash` on the zen gateway returns 0 bytes, or streaming with only `: keep-alive` and no content, while other models on the same key answer. This is not something our retry can repair; it must be bounded and surfaced.

### R3 — Retry policy turns one stall into 40 minutes. **Confirmed (code + DB).**

`MAX_MODEL_RETRIES = 8` × 5-minute idle = 40 minutes before the run fails. The previous turn changed the policy so an **empty** idle stall gets one retry (`run/model_retry.rs`), leaving a stream that died after producing text on the full 8. The unit tests pass; this policy has not yet been exercised by a live stall.

### R4 — No reconciliation after a proxy restart. **Confirmed (code + DB).**

`Store::connect` has no step that closes runs left `running` by a dead process. The two orphan rows are the proof. This is why the four children can still look pending after the process that owned them is gone.

### R5 — The slot had no durable log. **Confirmed, partly fixed.**

The supervisor used `stdio: "ignore"`; the slot's `process.stderr.write` diagnostics were discarded. A recent patch added `slotStdio` → `bridge/flash-slot.log`, but the file is 0 bytes today because the slot writes nothing at request start. We still cannot answer "what was the slot doing at 16:58" for the incident.

### R6 — Why `retry-4` had no HTTP status. **Unknown.**

Two explanations remain: the slot never reached `writeHead`, or the proxy's recorder never wrote the status before the process was replaced.

### R7 — A second conversation cancelled the first chat. **Fixed, tested.**

`conversation/runtime.rs:272` called `finish_failed` then `return`, which ended the transport actor and dropped the first `RunGeneration`. The existing test `a_second_conversation_is_not_written_onto_the_first_stream` failed on the old code (`cancelled` 1, expected 0) and passes with `continue`.

---

## 6. What the recent patches claim, and what is actually proven

| Change | Status | Proof |
|---|---|---|
| Store write coordinator (abandoned `BEGIN IMMEDIATE` replaced, writers serialized) | Proven | `cargo test -p cursor-server --lib` 259 passed, including `a_connection_left_in_a_transaction_is_replaced_not_reused` and `writers_take_one_turn_at_a_time` |
| Self-gate (no `restart-slot`, exe swap, window reload, taskkill from a live turn) | Proven | `_proof_self_gate.mjs` 42/23/4/3; a live copy over the exe was refused with the sentence |
| Task child inherits the parent's effort and may nest | Proven live | child `7efe7fdb` max, grandchild `a9dfb935` max, `GRANDCHILD-OK` |
| Installed extension = repo folder (junction) | Proven | `dir /AL` one junction; three SHA-256 compares; one `extensions.json` entry |
| Supervisor health watchdog (3 failed probes → replace slot) | Code path verified, **not tested against a deliberate wedge** | `flash-supervisor.mjs:130`; `flash-supervisor.log` has one start line |
| Empty-stall retry cap | Unit-proven, **not live-proven** | 4 retry-policy tests |
| Cross-chat cancellation fix | Test-proven, **not live-proven after deploy** | the isolation test |
| `slotStdio` capture | Present, log empty | `flash-supervisor.mjs:60`, `flash-slot.log` 0 bytes |

This is the honest answer to "Codex patched you up thrice": the store, gate, effort, and junction work have run-level proof; the watchdog and the retry cap do not yet.

---

## 7. Plan

Ordered so each phase makes the next one provable. No phase changes the model id, the stable prefix, the tool list, or the extension surface.

### P0 — Instrument, no behavior change (30–60 min)

1. `bridge/pi-slot.mjs`: log one line at request begin, at `writeHead`, on first content/thinking/tool event, on `agent_settled`, and on abort. Include session id, request id if present, and elapsed ms. The fd already exists (`flash-slot.log`).
2. `cursor-byok`: record the first-byte time and header time on `llm_calls` (or a trace field) so "no headers" is distinguishable from "headers but no events".
3. Proof: run the `pi#5558` stall relay locally (a server that sends one role delta then keepalives) against a test slot on a spare port. The log must show begin → headers → no content → deadline. No real provider call.
4. Rollback: logging only.

### P1 — Slot turn deadline (the actual fix)

1. Add a content-inactivity deadline to `runTurn` and `continueAfterTools`: reset only on `text_delta`, `thinking_delta`, and tool events; 150 s without content → `slot.client.abort()` and a typed error to the proxy. Add a wall-clock cap (45 min) for a turn that keeps dribbling.
2. Check first whether `pi-ai` 1.4.0's `prompt(text, options)` accepts a signal or `idleTimeoutMs` on the SSE path; if it does, pass an `AbortSignal` and keep the slot timer as the outer bound. The bundled code is minified, so this is decided by a controlled repro, not by reading names.
3. Proof: unit test with a fake event source that never settles; the stall-relay test from P0; then one chat in `flash-testbed` with the relay pointed at it. Only then a live provider turn.
4. Rollback: an env flag disables the timer.

### P2 — Proxy reconciliation at startup

1. On `Store::connect` (single-instance ownership), mark runs left `running` as failed/interrupted and finish their `llm_calls` with a clear error. Cursor then shows an error or a retry instead of a permanent pending child.
2. Proof: a temp DB with one `running` run and one open call, open the store, assert both closed.

### P3 — First-byte bound

1. Split the 60-minute `provider_request_timeout` into a first-byte timeout (proposal 5 min) and a long wall clock for a stream that is producing events. This closes the `retry-4` shape if it is "no headers".
2. Proof: a local server that accepts the connection and never writes a byte; assert the failure time.

### P4 — Prove the prior patches on the live process

1. Two composers at once: one `bash` each, separate call ids and results, neither cancelled.
2. Gate: the exe-copy probe is still refused after the restart.
3. One Task child at max; read its session file.
4. Proof: session files + proxy DB, recorded in `docs/CHANGES.md`.

### P5 — Resume the recon, serially

One child at a time, bounded by P1, with the leads in `docs/RECON-2026-10-26.md` checked by the director before any edit. The four slices are the panel/`8771`, the catalog/proxy, the slot/bridge, and the Cursor surfaces.

---

## 8. Open questions

1. Does `pi-ai` 1.4.0's `idleTimeoutMs` apply to the SSE completions path or only to the Codex WebSocket path? Decided by the P0 repro.
2. Why did `retry-4` have no HTTP status? Answered by P0 instrumentation.
3. Is Cursor's `No result provided` the Task tool detaching immediately, or our own 409 from `handleBridgeCursorTool`? Answered by the P0 logs plus one controlled Task call.
4. Does the supervisor watchdog fire on a *blocked event loop* or only on a dead socket? Tested by P0's stall relay against a slot whose loop is deliberately blocked.

## 9. Non-goals

No second extension. No new tool. No model-id change. No sentence in the stable prefix. No UI automation. No taskkill. No phased production rollout: each phase ships with its proof or does not ship.

## 10. Evidence index

- `earendil-works/pi#5558` — streamed calls hang; keepalives defeat byte timeouts; content-event deadline required. https://github.com/earendil-works/pi/issues/5558
- `anomalyco/opencode#40479` — `deepseek-v4-flash` route returns keep-alive only. https://github.com/anomalyco/opencode/issues/40479
- Cursor forum, "Planning next moves stuck": https://forum.cursor.com/t/planning-next-moves-stuck/143985
- Upstream project: https://github.com/leookun/cursor-byok
- Code: `bridge/pi-slot.mjs:1030,1078,1125,629,1234`; `bridge/pi-cursor-bridge.ts:148,303,391`; `bridge/flash-supervisor.mjs:60,130`; `cursor-byok/server/src/run/engine.rs:258,438`; `run/model_retry.rs:7`; `provider/router.rs:124`; `config.rs`; `store/sqlite.rs:16`; `cursor/conversation/runtime.rs:272`.
- Live: `bridge/flash-deploy.log`, `bridge/flash-slot.log`, `cursor-byok-v3.db` (`runs`, `llm_calls`), `/health`.
