# Contract: Context Ledger (D5)

Status: v1, fixed for cycle 01 PLAN. Proposer: P4. Owner after coordinator acceptance: engine store/body layer. This scratch copy is never committed; the coordinator commits the accepted copy to `docs/knowledge/contracts/context-ledger.md`.

## Purpose

Replace lossy drop-oldest trimming of a RunInference history with a deterministic compaction plan. Every owner (user) message is kept verbatim. Old tool output becomes a retrievable stub instead of being deleted. The stable prompt prefix is never edited.

## Scope and invariant

- Input: `history: &[ProjectedMessage]` from `model/projection.rs:13-30`, `prompt: &PromptSpec`, and `budget: u64` computed by the *existing* formula at `api/cursor/inference.rs:2840-2853` (1M-window example: 883,616). Do not change the model id, system/tools bytes, `CONTEXT_RESERVE_DIVISOR`, output reserve, or estimator in `model/token_count.rs:9-23`.
- Output: a new `Vec<ProjectedMessage>` whose estimated tokens are `<= budget` whenever that is mathematically possible without deleting an OWNER message or the newest turn.
- Hard invariant: **every input message with `role == Role::User` appears in the output with byte-identical `content` and the same `message_id`, in the original relative order.** For `ProjectedContent::Parts`, every `ContentPart::Text.text` is preserved verbatim; image parts are preserved as references.
- Provider validity: the first output message must be `Role::User` (or `Role::System` only if a system message already occupied index 0 in the input); no output begins with a tool result; an assistant tool call is always immediately followed by its matching tool result if both survive.
- Frozen prefix: `prompt.instructions` and `prompt.tools` are read-only. `anchor_hash` is SHA-256 over the canonical JSON of `(instructions, tools)` plus the first 4 KiB of the first OWNER message; it must be identical across two plans for the same conversation unless the coordinator explicitly versions the prefix.

## Data shapes

```rust
struct LedgerPlan {
    messages: Vec<ProjectedMessage>,
    stats: LedgerStats,
}

struct LedgerStats {
    messages_before: usize,
    messages_after: usize,
    owner_kept: usize,
    active_kept: usize,
    evidence_stubbed: usize,
    summaries_reused: usize,
    estimated_tokens_before: u64,
    estimated_tokens_after: u64,
    budget: u64,
    anchor_hash: [u8; 32],
    dropped_owner_messages: usize, // must always be 0
}
```

Every field is emitted. `messages_before/after` feed the existing `TrimmedHistory` warning fields (`inference.rs:2801-2807`). `anchor_hash` is hex in logs, bytes in Rust.

## Layers and classification (deterministic)

1. **OWNER** — every `Role::User` message, plus any message whose text contains an owner-rule marker in a versioned set initially `{"<user_query>", "<system_reminder>"}`. Kept verbatim forever; never stubs, never summarizes, never reorders.
2. **ACTIVE** — newest messages whose cumulative estimated tokens fit a `ACTIVE_TOKEN_TARGET` equal to 25% of `budget`, walking backward from the end. Kept verbatim as a contiguous suffix beginning at a user turn (never start with a tool result).
3. **EVIDENCE** — any older `ProjectedContent::ToolResult` whose `content` exceeds `EVIDENCE_MIN_CHARS = 2_048`. Replaced **in place** (same ordinal and message_id) with a stub message of the same role. Exact stub text:

```
[evidence compressed; retrieve with evidence://<conversation>/<message_id>]
tool=<name> call_id=<call_id> sha256=<digest> chars=<original_chars>
<gist_first_line>
```

where `<digest>` is SHA-256 of the original `content`, `<gist_first_line>` is the first non-empty line truncated to 200 chars, and `<conversation>` is the opaque conversation id already in scope. The full content is not stored by this task; the digest and key make it retrievable by a future vault tool. Small tool results and all tool *calls* stay verbatim.
4. **SUMMARY** — a structured, versioned checkpoint block placed once after the OWNER anchor, in this exact text shape:

```
[context-ledger summary v1; from_message=<id>; to_message=<id>; generated_at_ms=<u64>]
<bullets produced by a deterministic extractor: last 5 OWNER messages, first line each>
```

The cycle-01 pure function *accepts* an existing `summary: Option<String>` and otherwise emits no synthesized summary (the model-driven summarizer is cycle 02). `summaries_reused` counts the accepted summary. A new summary is generated at most once per compaction boundary, never per turn.
5. **Assembly order:** frozen prefix (untouched) → OWNER anchor (all owner messages in original order) → SUMMARY (if accepted) → EVIDENCE stubs in original order → ACTIVE suffix verbatim. This order is fixed; implementers must not "improve" it with ranking.

## Versioning

- Contract version `1`. Additive stats fields require version `2` and coordinator approval; changing the stub text, layer order or anchor hash inputs requires a new contract version and a migration proof. `summary` text carries its own `v1` marker.
- The existing `trim_history_to_context` call site is not edited in cycle 01. Cycle 02 wiring replaces it with `plan_context`, keeps `TrimmedHistory` logging, and deletes the old function.

## Producer / consumers

- Producer: new pure module `cursor-byok/server/src/api/byok/context_ledger.rs`, wired in cycle 02 by the single owner of `inference.rs`.
- Consumer: native RunInference body shaping in `inference.rs:2794-2813`; its `ModelRequest.history`. The bridge/Claude path keeps its own transforms; this contract does not edit `claude-desktop.mjs`.
- Downstream: cache-telemetry proofs (D6/P2) may read `anchor_hash` from logs to detect prefix drift; they never write it.

## Error semantics

- Empty history → `LedgerPlan { messages: vec![], stats with all zero counters, anchor_hash of prompt only }`; no error.
- `budget == 0` → treat as `1`, same as `inference.rs:2845`.
- OWNER messages alone exceed `budget`: keep all OWNER messages verbatim and the last message only; set `estimated_tokens_after > budget` and log `owner_overflow=true`. Never drop an owner message to meet the number (D5 is absolute).
- No user message at all: keep the newest contiguous suffix that fits, strip leading tool results as today (`inference.rs:2898-2900`), and set `dropped_owner_messages = 0`.
- Serialization of a stub fails (invalid UTF-8 in gist): emit the stub with an empty gist and keep the digest; never fail the turn.

## Example

Input: user `OWNER_NEEDLE` at index 7; 1,800 tool results with unique needles; newest assistant call + tool result + user turn. Budget 883,616.
Output: all user messages verbatim (including index 7); 1,800 `[evidence compressed; retrieve with ...]` stubs with distinct keys/digests; the newest 25%-of-budget suffix verbatim; `owner_kept = <all users>`, `evidence_stubbed = 1800`, `dropped_owner_messages = 0`, `estimated_tokens_after <= 883616`, `anchor_hash` equal to the pre-compaction value. On today's code, `inference.rs:2895-2901` drops index 7 and none of these stats exist.
