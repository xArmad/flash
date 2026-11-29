# Contract: hold-or-divert (D2, D3, D4)

Status: v1.1 (cycle 02 round 2: the attempt vocabulary and the render-from-the-decision rule added at IDEATE round-2 merge; no field renamed, so no `v: 2`). Fixed before implementation. Rust producer: `cursor-byok/server/src/provider/failure.rs` + `api/cursor/inference.rs`. Consumers: route policy, owner text formatter, P2's `FlashStatus` emitter (`plan/contracts/flash-status.md`), the served-route logger, and the later Node/Claude adapter (same shape, transport specifics stay in the adapter).

## One decision, one renderer (added v1.1)

Every owner-visible string about routing — a failure list, a divert label, a status event's `human_reason`, and the served line in the engine log — is rendered from ONE value produced by the walk, never from a second read of the cooldown table after the walk has moved on. The value is `RouteDecision { requested, served, attempts, terminal }`, where each `Attempt { row, outcome, detail, until_ms }` has

| `outcome` | meaning |
|---|---|
| `cooling` | the row's cooldown had not expired when the walk reached it |
| `reserved` | the cooldown expired but another turn holds the 30 s probe lease: waited on, never re-probed, never called `live` and never reported as cooling |
| `tried` | a provider call was made on this row this turn and it refused |
| `served` | this row answered the turn's first event |

Rules: a row that `served` can never appear unavailable in the same turn's text; a `reserved` row reads `<label> reserved by another turn until <absolute local time>`; a failure list never prints a 16-hex id and never the word `live`; every list ends with one primary next action and the sentence that nothing was charged.


## Failure classification (one classifier, no raw status guessing)

`Failure` is produced by `classify_failure(&crate::Error, Option<u16>, Option<Duration>, &str)` from the provider error, the adapter's status (when the adapter exposes it), `Retry-After` and the route id. Status alone never decides; the gateway's typed error body and exact reset outrank defaults.

| field | type | meaning |
|---|---|---|
| `route_id` | String (16-hex internal id) | row that produced this failure. Never rendered to the owner; used for cooldown/log/event correlation. |
| `kind` | enum `transport \| quota \| balance \| rate_limit \| auth \| region \| upstream \| request \| no_route` | normalised cause. `transport` = the network (holdable); `quota`/`balance`/`rate_limit`/`auth`/`region` = route-owned; `upstream` = gateway/route failed with a retryable body; `request` = prompt/schema fault (never cools); `no_route` = chain walk found no available row. |
| `status` | Option<u16> | HTTP status from the adapter when available; `402`, `429`, `401`/`403`, `5xx`, else null. |
| `code` | Option<String> | stable gateway code when present, e.g. `GoUsageLimitError`, `insufficient_balance`, `enforced_spend_limit_reached`, `CreditLimitExceeded`. |
| `retry_after_ms` | Option<u64> | exact `Retry-After`/`retry-after`/reset delay parsed from the response; cross-checked with the meter reading. |
| `message` | String | short internal diagnostic, safe for the engine log; never copied verbatim into owner text. |

Mapping rules:
- `transport`: `classify_transport(&error)` is `Some` (connect/DNS/TLS/reset/no-answer); a request timeout is `transport` but not holdable (`TransportFault::holds() == false`).
- `balance`: 402 or `insufficient balance`/`insufficient credit`/`payment required`/`CreditLimitExceeded`/`InsufficientFunds`.
- `quota`: 429 with a Go usage-limit/quota class, or `quota exceeded`/`usage limit`/`resets in ...`.
- `rate_limit`: plain 429 with a bounded `retry-after` and no quota class.
- `auth`: 401/403 that is not an entitlement error from the usage/meter endpoint. A meter's 403 `EntitlementError` is `Failure{kind: upstream, route_id}` and leaves the row eligible (I2 web evidence).
- `region`: privacy-region body (`hosted outside europe`, `settings/privacy#regions`).
- `upstream`: `is_upstream_fault` (gateway `server_error`, "Upstream request failed" without a region phrase) or `5xx`.
- `request`: invalid parameter/prompt too long/context length/tool_call_id/unsupported parameter; never cools a route.
- `no_route`: produced by the policy itself, not by a provider.

A row whose cooldown has expired but whose 30 s probe lease is held by another turn is **not** `no_route` and is **not** `quota`: `decide` treats it as `hold` (skip it now, re-check at the lease end, cap at `EXHAUSTION_HOLD_CAP_MS`) and its `attempted_routes[].outcome="skipped"` detail says `reserved by another turn until <absolute time>`. This is I2 open question 4: a reserved row is waited on, not re-probed, and never presented as `(live)`.

## Decision outcomes (single loop)

`decide(failure, context) -> Decision` with `context = {route_id, chain, cursor, cooldowns, rescue, attempts, now_ms, emitted, cancellation, on_fallback}`.

| outcome | when | action |
| --- | --- | --- |
| `retry_same_group` | `transport` and holdable and before first output; or `rate_limit` with `retry_after_ms <= 30_000` and a probe/cooldown that allows it | hold/retry the **policy-selected** row, bounded by `NetworkWait.cap`; never a cooling row; at most one network hold per invocation; retry_after is honoured exactly when present. |
| `divert` | all rows of the requested model's chain are cooling/unavailable **and** a configured rescue row exists for that model, is not cooling, was not already tried this turn, and is enabled | rewrite `current` once to the rescue row, add it to `attempted_routes`, emit a visible `FlashStatus` with `phase=diverted`, then serve on it. Never divert a second time. |
| `hold` | all rows cooling/unavailable, no rescue row, or rescue is cooling; `earliest_back_ms` is known | keep the turn open with countdown/status heartbeats until `min(earliest_back_ms, now + EXHAUSTION_HOLD_CAP_MS)`, re-check cooldowns each tick; no cooling row is ever called; a client Stop cancels immediately. |
| `terminal` | `request` fault; `auth`/`region` with no usable successor; retry/divert/hold cap reached; cancellation; non-holdable transport; no route can serve and no deadline can be offered | end once with a stable `reason_code`, named labels, absolute local times and one primary next action. |

## Rescue-row configuration (stored, never hard-coded)

A new settings key, `model_rescues`, lives beside `model_fallbacks` in `cursor-byok/server/src/store/settings.rs` (`MODEL_FALLBACKS_KEY` at `:20`; read/write pattern at `:306` and `:324`, both a `BTreeMap<String, String>` in the existing `service_settings.value_json` table). Shape:

```json
{
  "2d8a5bfb585a2eb4": "<Hy4 Flash Free model hash>"
}
```

- The map key is the primary row's hash, or its request host (second lookup, mirroring `configured_fallback` at `inference.rs:1246-1265`); the value is the target row's hash. `applies_to` is deliberately not a second field: the policy applies to chats and children alike (D2) and the target row's own config decides whether it is enabled. A row whose hash is absent from `model_configs` yields no divert (logged, never invented). `model_fallbacks` stays append-only within a chain (`:909-925`); the rescue is consulted only when the chain cannot serve. Adding N rows needs no code change.
- Initial value is a config/seed change written through the existing `settings` API by the coordinator's committed seed step after implementation (no schema migration and no live DB edit by an implementer): DeepSeek V4.1 Flash primary row → Hy4 Flash Free row. No key, token, or row secret is stored here. A test store uses `set_model_rescues` with in-memory hashes.
- A rescue row already in `attempted_routes` or inside its cooldown is ineligible; a rescue to the same model id is ignored. The owner's explicit model pick is still named in the label; a divert is never silent.

## Caps and labels

| constant | value | note |
|---|---|---|
| `NETWORK_HOLD_CAP` | 900 s (existing, `transport_fault.rs:241-250,350`) | unchanged; one hold per invocation; backoff 1→30 s + jitter. |
| `EXHAUSTION_HOLD_CAP_MS` | 900_000 (15 min) | same class as the network hold; a 58 h reset is never held to its end. |
| `WAIT_HEARTBEAT_MS` | 5_000 | status heartbeat while holding; no content frame, so Cursor's resume guard spends no strike (`inference.rs:1954-1968`). |
| `HOLD_PROBE_RECHECK_MS` | 30_000 | re-read cooldown/meter while holding, with tokio fake time in proofs; no provider call to a cooling row. |
| `RESCUE_MAX` | 1 per turn | one divert, then normal chain logic on the rescue row; no rescue loop. |
| `FALLBACK_HOP_LIMIT` | existing constant in `inference.rs` | unchanged for in-chain hops. |

Owner-visible labels (rendered from `model_configs.display_name`; absolute local time = local timezone of the host, labelled, plus relative duration):
- divert: `Switched to <rescue label>; <requested label> back at <local time> (<relative>).`
- hold: `<requested label> is unavailable; waiting until <local time> (<relative>). Nothing was charged.`
- hold exhausted: `<requested label> is still cooling; earliest return <local time>. No route was called; this turn was not sent.`
- no-route terminal (replaces the F8 string): `<requested label> could not send this turn. <label> out of quota until <local time>; ... . Nothing was charged. Choose a live model or retry after the reset.` Never a 16-hex id and never the word `live` in a failure list; an unavailable row is `unprobed`, `reserved by another turn`, or `cooling until ...`.

## Status events handed to P2 (FlashStatus v0)

P1 is a producer only; the emitter module belongs to P2 and is wired by P1. Field names are taken verbatim from `plan/contracts/flash-status.md`: `phase`, `human_reason`, `since_ms`, `until_ms`, `next_action`, `serving_label`, `attempted_routes[]` (`label`, `outcome`, `detail`, `until_ms`), `progress_age_ms`, `heartbeat`, `resumed`; `ChildTerminal.outcome` and `reason_code` for the terminal.

| P1 trigger | event fields |
|---|---|
| route selected / hop | `phase=routing`, `serving_label=<display name of selected row>`, `attempted_routes` append `{label, outcome:"cooling"|"quota"|"balance"|"network"|"error"|"skipped", detail, until_ms}`. |
| hold begins / ticks / ends | `phase=network_hold`, `heartbeat=true` on ticks, `human_reason` with waited/cap, `until_ms = null` for a network hold, `next_action="wait for provider answer; retry inside route policy"`; on resume `phase=provider_request`, `resumed=true`. |
| exhaustion hold / ticks | `phase=capacity_wait` (added to `flash-status.md` v1 at contract freeze), `heartbeat=true` on ticks, `until_ms=earliest_back_ms`, `next_action="waiting for the reset; no auto-resubmit"`. |
| divert | `phase=diverted`, `serving_label=<rescue label>`, `human_reason` as above, `next_action="answer with the rescue row"`. |
| terminal | exactly one `ChildTerminal` with `outcome=quota_exhausted` for exhaustion, `network_exhausted` for a capped transport hold, `failed` for request/auth faults; `reason_code ∈ {all_routes_cooling, provider_402, network_hold_cap, request_fault, auth_fault, region_fault}`; `human_reason` and `resume_hint` from the labels above. |

## Needs from P2

Resolved at contract freeze (coordinator, 2026-11-19): `flash-status.md` v1 now has the `capacity_wait` phase; P1 emits it for the exhaustion hold. `until_ms` stays absolute unix ms and `attempted_routes[].outcome` values are frozen as listed.

## Versioning and error semantics

- v1 of this contract. Additive fields (new `Failure.kind`, new `Decision` metadata) do not require a version bump; changing a field name or an outcome's meaning does (`v: 2`).
- A classification failure fails closed: unknown provider text becomes `Failure{kind: request}` (no cooldown, no divert, honest terminal), never a silent retry of a cooling row.
- A rescue config that cannot be read (missing/invalid settings row) is treated as no rescue: hold/terminal path, with a log line; it never invents a target.
- No key or token is ever placed in `Failure.message`, labels, status events or logs; the internal `route_id` is a row hash, not a credential.

## Example

All Go rows cooling (F8) with the configured rescue:

```
Failure{kind:no_route, route_id:<primary>, status:null, retry_after_ms:null,
        code:"all_routes_cooling", message:"chain has no available row"}
Decision{outcome:divert, target:<Hy4 hash>, label:"Hy4 Flash Free"}
FlashStatus{phase:"diverted", serving_label:"Hy4 Flash Free",
  human_reason:"Switched to Hy4 Flash Free; DeepSeek V4.1 Flash back at 11/22 03:25 UTC (47h52m).",
  attempted_routes:[{label:"DeepSeek V4.1 Flash (Go 1)",outcome:"cooling",until_ms:<abs>}, ...]}
served-route log: call_id=<id> requested=<primary> served=<Hy4 hash> hop=divert
```
