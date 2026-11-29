# Contract: Bounded State Store (D10)

Status: v1, fixed for cycle 01 PLAN. Proposer: P4. The coordinator commits the accepted copy to `docs/knowledge/contracts/bounded-state.md`. Cycle 01 creates the measurement module and this contract; no live retention job is enabled.

## Purpose

Split engine state by lifetime: a **hot** SQLite ring (live sessions, route/cooldown state, settings, newest checkpoints) under a 1 GiB budget, and **bulk** canonical messages in content-addressed files. History stays recoverable, but the file the engine opens on every turn stops growing without bound.

## Measured baseline (this session, metadata only, live DB never opened)

- `C:\Users\armad\.cursor-byok-v3\cursor-byok.db` = `93,060,845,568` bytes; WAL = `4,738,032` bytes.
- C: free = `279,707,582,464` bytes (`260.5 GiB`); E: free = `103.1 GiB` (too small for a copy). `sqlite3` CLI not on PATH; `python` = `C:\Python314\python.exe` with stdlib `sqlite3`.
- Source: `store/checkpoints.rs:327-361` inserts each canonical message and one `checkpoint_messages` row per message for every checkpoint; `store/llm_calls.rs:69-101,105-133,156-213` stores request/response bodies when detailed logging is on; `store/storage.rs:37-110` is manual-only and explicitly leaves conversation/checkpoint data; `recorder.rs:114` gates detailed bodies with no retention; no `VACUUM`/`journal_size_limit`/`wal_checkpoint` anywhere in `server/src`. `freelist_count=0` at recent startups (I5).
- Not a claimed cause: I5 and I8 agree the 93 GB file is not proven to have caused the 11-18 wedge or the three 11-19 abrupt exits (REJECTED.md). This is capacity and diagnosability work.

## Data shapes

```ts
type Digest = string; // 64 hex chars, SHA-256 of canonical message bytes (store/checkpoints.rs:365-373)

type BlobRef = {
  schema: 1;
  digest: Digest;
  conversation_id: string;
  byte_length: number;
  created_at_ms: number;
  path_template: "transcripts/<first2>/<digest>.jsonl.zst"; // relative to .cursor-byok-v3/
  verified: boolean; // set only after sha256(read-back) == digest
};

type HotRowClass =
  | "settings" | "model_configs" | "route_state" | "runs"
  | "conversation_checkpoints" | "checkpoint_messages" | "llm_calls" | "traces";

type RetentionPolicy = {
  schema: 1;
  hot_budget_bytes: 1_073_741_824;       // 1 GiB
  alert_bytes: 838_860_800;              // 800 MiB
  hot_checkpoints_per_conversation: 8;   // newest, never delete head
  hot_message_age_days: 30;
  wal_limit_bytes: 8_388_608;            // 8 MiB observed ceiling
  blob_dir: ".cursor-byok-v3/transcripts/";
  maintenance_idle_only: true;
  write_order: ["blob+index verified", "delete hot row"]; // invariant
};

type TableMeasurement = {
  table: string;
  rows: number;
  estimated_bytes: number; // SUM(LENGTH(CAST(* AS BLOB))) summed over payload columns
  method: "dbstat" | "length-cast";
};

type CopyReport = {
  schema: 1;
  measured_at_ms: number;
  source_bytes: number;
  wal_bytes: number;
  source_last_write_utc: string;
  copy_path: string;           // $env:TEMP scratch; deleted after report
  copy_sha256: string;
  copy_bytes: number;
  free_bytes_before: number;
  free_bytes_after: number;
  tables: TableMeasurement[];  // ranked by estimated_bytes desc
  pragma: { page_count: number; page_size: number; freelist_count: number; journal_mode: string };
  projected: {
    hot_bytes_after_30d: number;
    blob_bytes_total: number;
    within_budget: boolean;
  };
  cleanup: "deleted" | "failed-path-reported";
};
```

## Copy-first measurement (cycle 01 first safe step)

1. Preflight on metadata: source is the live DB path, destination is `$env:TEMP\flash-db-measure-<UTC-stamp>` on C:, `free_bytes >= source_bytes + 2 GiB`, no Flash process has a handle on the destination. Abort otherwise.
2. Copy main file, WAL and SHM to the stamped temp directory by streaming with SHA-256; compare byte count and digest. Expected time ~7.5 min at 200 MB/s, ~15 min at 100 MB/s; abort below 50 MB/s or if headroom is lost. The copy is a point-in-time snapshot, not a consistent backup; suitable for size census only.
3. Query with Python stdlib `sqlite3` in **read-only URI mode** on the copy: `sqlite3.connect("file:<copy>?mode=ro&immutable=1", uri=True)`. Enumerate `sqlite_master` tables, row counts, estimated payload bytes, `PRAGMA page_count/page_size/freelist_count/journal_mode`. Never select `api_key` values; table-name and size columns only.
4. Save `CopyReport` JSON to the same temp folder and print a redacted summary to stdout. Delete the entire stamped temp directory in `finally` on success; on failure print the path for inspection and never reuse it.
5. The implementer runs only the synthetic-DB proof; **the coordinator alone runs the real copy** with `--copy-live --i-affirm-sandbox` after proof review.

## Versioning

- Contract version `1`. Changing the 1 GiB/800 MiB/WAL limits, the 30-day window or the blob path requires coordinator approval and a proof that measures the new projection on a copy. Adding a new hot row class is additive within v1.
- Blob content is immutable: a digest collision check happens on write; a verification read failure marks `verified=false` and keeps both the hot row and blob (no delete).

## Producer / consumers

- Producer of `CopyReport`: new `bridge/db-copy-measure.mjs` (cycle 01), driven by `bridge/_proof_db_copy_measure.mjs`.
- Producer of blobs and refs: future Rust maintenance module (cycle 02), inserted only after the measured report and behind a flag. It uses the existing `message_digest` in `store/checkpoints.rs:365-373`; it does not change the digest algorithm.
- Consumers: the checkpoint/resume path reads a `BlobRef` when a hot row was evicted; the health/status plane may read `hot_bytes`, `wal_bytes`, `last_maintenance_ms` as info-only telemetry (P2's `FlashStatus`, never a request body). No renderer edits in cycle 01.
- Interaction with D7/D8: blobs may contain secrets in old tool output. A future redaction pass must be applied **before** writing a blob; retention must not delete evidence needed for revert-safety until the D8 owner agrees. Cycle 01 only measures.

## Error semantics

- Any attempt to open the live DB path in the measurement module → `forbidden_path` error naming the path, no connection attempted.
- Free-space or hash check failure → abort before any deletion, report the scratch path; no partial copy is reused.
- `dbstat` unavailable → fall back to per-table `length-cast` estimates and mark `method` in the report; never claim byte-exact totals.
- Maintenance (future): never run inside a request path; never delete the newest checkpoint; if blob write or verification fails, keep the hot row and log a named error; if `hot_bytes > alert_bytes`, emit telemetry but do not kill or reload the engine.

## Example

Synthetic proof: a temp SQLite DB with `checkpoint_messages` 120 KiB, `llm_call_requests` 60 KiB, `blobs` 20 KiB. `buildTableReport` ranks them in that order and `projected.within_budget == true` for a 1 GiB budget. The same module refuses `source = C:\Users\armad\.cursor-byok-v3\cursor-byok.db` in phase A. On today's code there is no report, no budget, and `store/storage.rs:37-110` leaves all conversation/checkpoint rows in the 93 GB file.
