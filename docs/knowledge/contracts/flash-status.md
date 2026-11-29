# Contract: FlashStatus event plane (D1, D9)

Status: v1 (P2, cycle 01 PLAN). Fixed before implementation; P1 route policy emits into it, P2 owns the event module and the host transport. The coordinator commits the final copy to `docs/knowledge/contracts/flash-status.md`.

## Purpose

One versioned event stream describes the state of every top-level turn and every Task child. The Rust engine is the only producer. `bridge/provider-host.mjs` stores and forwards events without reading bodies. The ⚡ pill (`bridge/flash-switch/extension.js`), the control panel (`bridge/flash-switch/control.js`) and the chat strip (`bridge/patch-chat-usage-strip.mjs`) only render it; they never infer state from logs, timers, or model names.

## Transport

- Engine exposes `GET /__byok-api__/api/flash-status?after_seq=<u64>&limit=<1..1000>` on its control/API listener (the :55613 family; do not add a new port). It is a read-only endpoint. Response JSON: `{ "events": FlashEvent[], "next_seq": u64, "truncated": bool, "gap": bool }`. Add the route in `api/cursor/handlers.rs` beside `/__byok-api__/api/route-health` (line 57) and return axum JSON; no request bodies, no provider calls.
- The host polls that endpoint with async `fetch` + `AbortSignal.timeout(1500)` (never `execFileSync`/`spawnSync`: AGENTS.md:51-52), default 250 ms while any turn is busy, 2000 ms when idle. One in-flight poll only; a timeout logs and retries with bounded backoff, never kills a turn. Configure the engine base URL from existing port discovery/env; never a new hardcoded port literal. Default to the :55613 API listener; if it is down, mark status stale and keep the last buffer.
- The host exposes `GET /flash-status?after_seq=<u64>&limit=<1..1000>` on :8766 beside `/health`, the same route surface the extension, panel and strip already poll. The strip runs in the renderer on :8771, so the provider-host :8771 `/control` tree also proxies this one read-only route to the same buffer (no new port). The host stores only the events; it assigns no fields and parses no bodies beyond JSON envelope validation.
- `after_seq` is exclusive: events with `seq > after_seq`, ascending. `next_seq` = last returned seq (or the caller's `after_seq` if empty). `truncated=true` means `limit` was hit; poll again. Consumers keep their own last-seen seq; dedupe on `(turn_id, child_id, seq)`.
- Retention in v1 is an engine in-memory ring of 10,000 events or 30 minutes, whichever expires first, and a host mirror capped at 10,000 events / 5 minutes, dropped on engine-restart seq reset. A durable `flash_status_events` table with 7-day retention is a v1.1 option owned by the P4 retention work, not part of cycle 01 (it would add a migration and touch the 93 GB DB's schema). When a requested `after_seq` has been evicted, return `gap:true` with no events so consumers jump to the newest state instead of showing a stale label.
- `follow` is intentionally OUT of v1: three read-only pollers are enough at this scale (I8's OpenCode shape supplies seq/replay; live follow can be added as v1.1 without breaking consumers). `POST /flash-status/client-phase` is the only write route, holds one advisory client-phase record per composer in host memory, and is bounded as described below; it never changes engine, routing or account state.
- Every event body is log-safe: the producer redacts credential-shaped strings and raw 16-hex row ids from `human_reason`, `next_action`, `detail` and `resume_hint`; labels come from `model_configs.display_name`. No prompt text, request body, full hash, key, token or cookie is transported. `turn_id`/`child_id` are opaque request ids, not secrets.

## Event envelope

```ts
type FlashEvent =
  | { v: 1; seq: u64; kind: "FlashStatus"; emitted_at_ms: i64; turn: TurnRef; status: FlashStatus }
  | { v: 1; seq: u64; kind: "ChildTerminal"; emitted_at_ms: i64; turn: TurnRef; child: ChildTerminal };

type TurnRef = {
  turn_id: string;        // request_id from Cursor's RunInference, stable for one turn
  child_id: string | null; // null = top-level turn; else the Task child id
  conversation_id: string | null; // opaque id only; never title or prompt text
};
```

`seq` is a single engine-wide monotonically increasing u64, assigned when the event is created (not when sent). Exactly one event per state change; no event with an identical `(turn_id, child_id, phase, human_reason, attempted_routes, next_action)` tuple is emitted twice without a change in `progress_age` bucket. `v` is the schema version; consumers ignore unknown fields and surface `unsupported_version` when `v > 1`.

### FlashStatus (state events)

| field | type | meaning |
|---|---|---|
| `phase` | enum string | `submitted`, `registration_wait`, `planning`, `routing`, `provider_request`, `streaming`, `network_hold`, `capacity_wait`, `diverted`, `compacting`, `waiting_child`, `tool_call`, `finished`, `failed`, `cancelled` (`capacity_wait` = every route of the requested model is cooling and the turn is held until the earliest reset; added by the coordinator at contract freeze for P1's exhaustion hold) |
| `human_reason` | string | short owner-facing sentence; names accounts/models by display label, local reset times absolute. Never a hash, path, token or full prompt. |
| `since_ms` | i64 unix ms | when this phase began |
| `until_ms` | i64 \| null | known deadline (cooldown reset, watchdog expiry); null when unknown |
| `next_action` | string | what happens next in owner words ("waiting for Cursor hook registration", "retrying at 11:22 03:25", "no auto-resubmit") |
| `serving_label` | string \| null | display label of the row actually serving; null before a route is chosen. Never a key or a row id alone. |
| `attempted_routes` | array of `{ label: string; outcome: enum("cooling","quota","balance","network","error","skipped"); detail: string; until_ms: i64 | null }` | routes tried, in order; labels only |
| `progress_age_ms` | i64 | wall time since the last real progress (streamed bytes/tool result/route decision). Engine frames, hook logs and heartbeat polls are NOT progress (see Liveness). |
| `heartbeat` | bool | true for a `waiting_child`/`network_hold`/`capacity_wait`/`registration_wait` keepalive that resets liveness but never counts as progress. |
| `resumed` | bool | true when the event is the first after a network hold, so the UI can say "resumed". |

The engine MUST set `heartbeat=true` and `progress_age_ms` unchanged for status-only keepalives during `waiting_child`, `network_hold` and `provider_request` silence. These events are transported to the pill/panel/strip only. They MUST NOT be turned into a final empty text marker or any other non-heartbeat Cursor frame: I4 F-B (`inference.rs:1954-1968`, the two-strike `Vqh=2` resume guard) counts every non-heartbeat frame as progress and would spend a strike. Heartbeats keep the host-side liveness clock alive and are the only permitted progress substitute. `progress_age_ms` changes only on real bytes, a tool result, or a route decision.

Mandatory (v1, cycle 02 round 2): while a turn is in `network_hold` or `capacity_wait`, a status heartbeat is emitted at least every 5 s (`WAIT_HEARTBEAT_MS` in `hold-or-divert.md`), carried to the client by the session's existing 10 s `RunInferenceHeartbeat`, so no turn is silent for 5 s or longer (D9). A turn that ends of exhaustion emits exactly ONE `ChildTerminal` (`outcome=quota_exhausted`, `reason_code=all_routes_cooling`) at its single terminal, and a turn that ends of a capped network hold emits exactly one with `network_exhausted` / `network_hold_cap`.

### Client-reported phases (F1, out-of-band)

The stall I1 measured is before the engine sees a request. The extension (extension host, not the host process) reads the newest `cursor.requestTraces.log` incrementally by byte offset and reports a named phase to the host in a **separate** labelled snapshot beside the event buffer: `{ source:"client", composer_id, turn_id?: string, phase: "registration_wait"|"hook_wait"|"submitting"|"first_response", since_ms, human_reason, next_action }`. The engine never guesses client phases and the Rust event stream does not carry them in v1. The extension sends this snapshot to the host with a bounded `fetch` POST to a new **status-only** route (`POST /flash-status/client-phase`); it is the sole exception to "no state-changing endpoint" and it writes only this in-memory client phase record — never account, routing, turn or provider state. The host must reject a body containing unknown fields, cap it at 8 KB, and expire each record after 60 s. A client phase is advisory, never a terminal, and is cleared on the first engine `FlashStatus` for the same turn.

### ChildTerminal (exactly one per child)

| field | type | meaning |
|---|---|---|
| `outcome` | enum | `success` \| `failed` \| `cancelled` \| `quota_exhausted` \| `network_exhausted` |
| `reason_code` | string | machine-stable code, e.g. `all_routes_cooling`, `provider_402`, `hook_registration_missing` |
| `human_reason` | string | owner-facing, same naming rules as status |
| `resume_hint` | string | what the owner can do ("continue this chat after <local time>", "retry; nothing was auto-resubmitted") |
| `finished_at_ms` | i64 | when the child ended |

## Versioning and error semantics

- Additive fields require `v` bump only when a consumer must change behaviour; unknown fields are ignored. A breaking field rename requires `v: 2` and a new envelope kind.
- Producer must never include secrets, raw request bodies, full hashes as the sole identifier, or port literals in display text. `until_ms` uses unix ms; renderers localize.
- Host on poll failure returns last buffered events and `truncated=false`; it must not invent events. If the engine restarts and seq goes backwards, the host drops older cached events and records a `reset` marker in its own health response.

## Example sequences

### Normal turn
```
seq1 FlashStatus phase=submitted human_reason="Turn accepted; registering hooks" next_action="waiting for Cursor context provider" progress_age_ms=0
seq2 FlashStatus phase=routing serving_label="DeepSeek V4.1 Flash (Go 1)" attempted_routes=[] progress_age_ms=120
seq3 FlashStatus phase=streaming progress_age_ms=140
seq4 FlashStatus phase=finished human_reason="Answered with Go 1" progress_age_ms=900
```

### Network hold
```
seq10 FlashStatus phase=provider_request progress_age_ms=0
seq11 FlashStatus phase=network_hold human_reason="Network interrupted; holding the turn (no resubmit)" until_ms=null next_action="wait for provider answer; retry inside route policy" progress_age_ms=0
seq12 FlashStatus phase=network_hold heartbeat=true progress_age_ms=4000
seq13 FlashStatus phase=streaming resumed=true human_reason="Network back; continuing on Go 1, inside the route policy" progress_age_ms=0
```

### Divert to rescue row
```
seq20 FlashStatus phase=routing attempted_routes=[{label:"DeepSeek V4.1 Flash (Go 1)", outcome:"cooling", until_ms:<abs>}, {label:"DeepSeek V4.1 Flash (Go 2)", outcome:"cooling", ...}]
seq21 FlashStatus phase=diverted serving_label="Hy4 Flash Free" human_reason="Switched to Hy4 Flash Free; DeepSeek V4.1 Flash (Go 1) back at 11/22 03:25 UTC" next_action="answer with the rescue row" progress_age_ms=0
seq22 FlashStatus phase=streaming serving_label="Hy4 Flash Free" ...
```

### Child quota death
```
seq30 FlashStatus turn_id=T child_id=C phase=provider_request ...
seq31 FlashStatus turn_id=T child_id=C phase=routing attempted_routes=[Go 1 cooling, Go 2 cooling, Go 3 cooling] progress_age_ms=0
seq32 ChildTerminal turn_id=T child_id=C outcome=quota_exhausted reason_code=all_routes_cooling human_reason="All DeepSeek V4.1 Flash rows are cooling; back at 11/23 00:00 UTC" resume_hint="Continue this chat after the reset; nothing was auto-resubmitted" finished_at_ms=<abs>
seq33 FlashStatus turn_id=T child_id=null phase=waiting_child human_reason="Child C stopped: all rows cooling; parent continues without auto-resubmit" ...
```
