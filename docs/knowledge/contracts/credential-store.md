# Contract: Credential Store (D7)

Status: v1, fixed for cycle 01 PLAN. Proposer: P4. The coordinator commits the accepted copy to `docs/knowledge/contracts/credential-store.md`. No real key value appears in this contract, scratch board or proofs: at most a shape and the last two characters.

## Purpose

One canonical, encrypted source for every provider credential. Legacy files (`the old agent login file (removed)`, `bridge/go-accounts/homes/*/auth.json`, engine `model_configs.api_key`) become *generated compatibility outputs* written by exactly one writer, then are deleted after a measured week of zero live reads. This resolves notes.md:22-25 (`Yj` vs `zG` drift) instead of adding another plaintext copy.

## Data shapes

```ts
type CredentialId = string; // opaque, e.g. "crd_01J..."; never the key or a hash of it
type SecretRef = `vault://go/${CredentialId}`
               | `vault://deepseek/${CredentialId}`
               | `vault://claude/${CredentialId}`;

type CredentialRecord = {
  schema: 1;
  credential_id: CredentialId;
  provider: "opencode-go" | "deepseek" | "anthropic";
  label: string;              // display label; no key bytes
  tail2: string;              // last 2 alphanumeric chars only
  sealed_blob: string;        // base64 DPAPI (CurrentUser) ciphertext, never printed
  gaslight?: never;           // reserved; no field holds plaintext
  created_at_ms: number;
  rotated_at_ms: number | null;
  enabled: boolean;
  compat: CompatTarget[];     // files that may be generated from this record
};

type CompatTarget = {
  kind: "pi-shared-auth" | "pinned-home-auth" | "engine-model-config";
  path_template: string;      // relative or env-derived; never an absolute user path in git
  last_generated_at_ms: number | null;
  last_observed_read_at_ms: number | null;
  read_count_week: number;    // measured by read probe, never guessed
  retire_after_zero_read_days: 7;
};

type CredentialStore = {
  schema: 1;
  canonical_path: string;     // one file, e.g. <config>/credentials/store.json
  records: CredentialRecord[];
  writer_id: string;          // exactly one process/module is allowed to commit writes
  last_write_ms: number;
};

type DriftReport = {
  schema: 1;
  generated_at_ms: number;
  rows: Array<{
    source: string;           // logical name, e.g. "go-account/<id>", "shared-auth"
    path_class: "canonical" | "legacy-compat" | "forbidden";
    provider: string;
    credential_id: CredentialId | null;
    tail2: string;
    sha256_of_value: string;  // integrity compare; never the value
    byte_length: number;
    exists: boolean;
  }>;
  drift: Array<{
    source_a: string; source_b: string;
    reason: "tail_mismatch" | "digest_mismatch" | "missing_ref" | "plaintext_copy" | "forbidden_path";
    detail: string;           // paths and masked tails only
  }>;
  summary: { rows: number; drift: number; plaintext_copies: number; forbidden_paths: number };
};
```

## Storage and crypto

- Canonical store is one JSON file containing `sealed_blob` values produced by Windows DPAPI `CryptProtectData` with `CurrentUser` scope. The existing primitive is `bridge/claude-secret.mjs:56-74` (`PROTECT`/`UNPROTECT`, `protectText`, `unprotectTextAsync`), already used for two `key.bin` files. Reuse it; do not invent a second crypto path.
- A plaintext value exists only in memory between `unprotectTextAsync()` and injecting the `Authorization` header. Clear the existing bounded cache on forget/switch (`claude-secret.mjs:14-16`). No plaintext is logged, stored in the event plane, or written to scratch.
- `CredentialRef` is opaque to the UI: panel and extension may render `label` and `tail2` only. This follows OpenRouter's write-only credential rule (I7 web evidence).
- Engine `model_configs.api_key TEXT NOT NULL` (`migrations/0001_initial.sql:144`, `0004_flatten_model_configuration.sql:10`, `store/models.rs:137,153,277,310`) becomes `api_key_ref TEXT` in a future migration; until then the canonical store maps a ref to the string the engine expects, injected at the last possible point (`inference.rs:1062,1144-1149`). No migration in cycle 01.

## Versioning

- Schema `1` across all shapes. A new crypto scope, provider or compat target requires schema `2` and an explicit migration proof. A change to the masking rule (last-2) requires coordinator approval (it is an owner-visible display rule).
- `tail2` is derived from the secret at write time and stored; the detector compares it against each compat file's derived tail. It is never a prefix or a full value.

## Producer / consumers

- Future single writer (cycle 02): one module, e.g. `bridge/credential-store.mjs`, imported by `bridge/go-accounts.mjs` and `bridge/claude-accounts.mjs`. Today's two plaintext writers at `go-accounts.mjs:133-145` (`writeGoKeyFile`), `:165-174` (`pinGoHome`), `:224-247` (`addGoAccount`) and `claude-accounts.mjs:1360-1363` (`replaceGoKey`) are consolidated behind it. Cycle 01 creates only the *detector*, not the writer.
- Detector producer (cycle 01): `bridge/credential-drift.mjs` + `bridge/_proof_credential_drift.mjs`. It reads path/tail/digest metadata, never a real file unless `FLASH_DRIFT_REAL_ROOT=1` and the coordinator explicitly runs it.
- Consumers: panel account rows (P2 surfaces, read-only), engine credential resolver (cycle 02), publishability gate (P3, pure-function use only). No consumer writes a legacy file.
- Compat readers: legacy `the old agent login file (removed)` and pinned homes are read-only to Flash after migration; the week-long zero-read window is measured by a probe that records *observed reads*, not an assumed timer.

## Error semantics

- Vault read failure → fail closed with a named, actionable error ("Windows could not unlock <label>; retry or re-add the key"). Never fall back to a plaintext file, never log the blob.
- Unknown `CredentialRef` → `unknown_credential` error with the ref string only (refs contain no secret).
- Detector path outside the three declared roots → `forbidden_path` error naming the path, abort the report; no file is opened.
- Detector run with an env path equal to a live root (no sandbox) → abort before any read (same discipline as `_proof_s74_control_security.mjs`).
- Compat generation failure → the canonical record remains authoritative; the writer reports which compat targets are stale, does not roll back a valid secret write.
- Deletion of a legacy file is allowed only when `read_count_week == 0` for **7 consecutive days** and the coordinator records the measurement. No deletion in cycle 01.

## Example

Synthetic proof fixture only: a canonical record `{provider:"opencode-go", label:"Go test", tail2:"ab", sealed_blob:"<fake base64>"}` with ref `vault://go/crd_test`; a shared auth file with fake key tail `cd`; three pinned homes with tail `ef`. `DriftReport.drift` contains `tail_mismatch` rows for each source against the canonical `ab`, `plaintext_copy` rows for the auth files, and zero secret values in any field. On today's code the measurement is impossible: `go-accounts.mjs:245`/`:262` write the raw key to `GO_AUTH`, and `pinGoHome` copies it to every home; no ref or digest agreement exists.
