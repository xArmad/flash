# Contracts

Interfaces fixed before implementation so parallel implementers build pieces that fit the
first time. Changed only by the coordinator, before the implementation that uses them, with a
version bump when a consumer must change behaviour.

| Contract | Decisions | Producer | Consumers |
|---|---|---|---|
| `flash-status.md` | D1, D9 | engine (`api/cursor/flash_status.rs`) | provider host bus, ⚡ pill, control panel, chat strip |
| `hold-or-divert.md` | D2, D3, D4 | engine route policy (`provider/failure.rs`, `api/cursor/inference.rs`) | FlashStatus events, owner-visible errors |
| `publish-gate.md` | D8 | `bridge/_publish_gate.mjs` | coordinator's publication check, pre-commit use |
| `context-ledger.md` | D5 | `api/byok/context_ledger.rs` | the body-shaping path (wired in cycle 02) |
| `credential-store.md` | D7 | one credential writer (cycle 02) | engine rows, bridge accounts, drift detector |
| `bounded-state.md` | D10 | engine store maintenance (cycle 02) | DB copy census (cycle 01) |

Frozen 2026-11-19 at the end of cycle 01 PLAN. At freeze the coordinator added the `capacity_wait`
phase to `flash-status.md` so the exhaustion hold in `hold-or-divert.md` has its own phase instead
of borrowing `waiting_child`.
