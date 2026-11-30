# Contract: publish gate and named fixtures (D8)

Status: v1 (P3, cycle 01 PLAN). Fixed before implementation. No key value is ever printed or stored by this contract.

## Purpose

One read-only gate decides whether a candidate file set is safe to publish. It replaces the current stdin-only scanner in `bridge\_audit_secret_scan.mjs`, which misses the owner's real `oc_sk_...` shape and reports legitimate proof fixtures as hits. It is an evidence gate, not a history rewriter: it never edits, deletes, stages, commits, pushes, or calls a state-changing endpoint.

## Public API

`bridge\_publish_gate.mjs` exports:

```ts
type GateInput = {
  files: string[];        // repo-relative paths from `git add -A --dry-run` or `git ls-files`
  cwd?: string;           // defaults to the repo root; may be a temp sandbox in proofs
  nowMs?: number;         // injected clock for expiry tests
};
type GateResult = {
  ok: boolean;
  scanned: number;
  findings: Array<{
    file: string;
    line: number | null;  // null for path findings
    rule: string;         // pattern or path name, never a matched value
    kind: "secret" | "path" | "invalid";
  }>;
};
export function scanPublishSet(input: GateInput): GateResult;
```

CLI parses `git add -A --dry-run` lines from stdin, prints one `file:line rule` per finding plus `scanned=N hits=M`, and exits 0 when `hits=0`, 1 otherwise. It prints only file, line and rule name. It must also accept `--list` (scan the paths passed as arguments) so a proof can drive it in a temp sandbox without git.

## Pattern rules (all case-sensitive)

| rule id | regex | note |
|---|---|---|
| `opencode-key-shape` | `/oc_sk_[A-Za-z0-9_-]{16,}/` and `/oc[-_]?sk[-_][A-Za-z0-9_-]{16,}/` | catches the real shape; second regex covers separators |
| `anthropic-key-shape` | `/sk-ant-[A-Za-z0-9_-]{20,}/` | keep current |
| `openai-style-key` | `/\bsk-[A-Za-z0-9]{32,}/` | keep current |
| `bearer-literal` | `/Bearer\s+[A-Za-z0-9._-]{30,}/` | keep current |
| `sessionKey-value` | `/sessionKey["'=:\s]+[A-Za-z0-9%._-]{30,}/` | keep current |
| `oauth-token-value` | `/"(?:access|refresh)_token"\s*:\s*"[A-Za-z0-9._-]{20,}"/` | keep current |
| `google-api-key` | `/AIza[0-9A-Za-z_-]{35}/` | keep current |
| `github-token` | `/gh[pousr]_[A-Za-z0-9]{36,}/` | keep current |
| `private-key` | `/-----BEGIN [A-Z ]*PRIVATE KEY-----/` | keep current |
| `opencode-masked-tail` | `/oc_sk_[A-Za-z0-9_-]{0,3}(?:\.\.\.|…)[A-Za-z0-9]{1,4}\b/` | allowlisted as masked, not a hit |

All regexes are applied per line to files smaller than 5 MiB; `SKIP-LARGE <file>` is a non-fatal finding of kind `invalid` so an unscannable file cannot silently pass.

## Named fixtures (allowlist)

`bridge\_publish_fixture_allowlist.json` is a versioned JSON object:

```json
{
  "v": 1,
  "fixtures": [
    { "id": "s179-proof-keys", "file": "bridge/_proof_s179_claude_windows.mjs",
      "lines": [39, 167, 168], "reason": "constructed offline fake tokens; no live value",
      "expires": null, "added_by": "cycle-01-P3" }
  ]
}
```

A finding is suppressed only when **all** of `file`, `line` and an active `id` match; `expires` (ISO ms) makes a fixture expire automatically. The allowlist itself is scanned as a normal file: a literal that matches a real key pattern inside it is a finding, not a suppression. Adding a fixture requires a reason and an owner id; there is no global "skip proofs" rule.

## Path findings (independent of content)

Always fail, with `kind: "path"`, unless the caller passes `{ publishProfile: "owner-private-diagnostics-v1" }` **and** the file is in the explicit opt-in list of that profile:

- `PROGRESS.md`
- `_stuck_answer.txt` and any `*_answer*` file
- `bridge/_cli_models.txt`
- `bridge/pi-stable-rules.md`
- `workspace/**`
- `.cursor/rules/workspace-state.mdc`
- `docs/source-chats/**`
- `bridge/the old session folder (removed)/**`
- `bridge/go-accounts/**`
- `bridge/*.log`, `bridge/transcript-watcher-state.json`

The profile is a declaration, not a default. `git add -A --dry-run` must fail on today's working tree because of these paths, even if all contents are clean. This is the proof that the path rule is live; the implementation must not add blanket ignore rules for the owner's project-knowledge files without the coordinator's explicit decision.

## Error semantics

- A missing/unreadable file is `invalid`, not a silent pass.
- A malformed allowlist entry is `invalid`; the gate fails closed.
- Findings never carry the matched text, only the rule id.
- The gate is deterministic: same input and clock produce the same output.
- It never writes to disk. The single writer of the allowlist is a human-reviewed edit; no proof writes it.

## Example

Input: `["bridge/_audit_secret_scan.mjs", "bridge/_proof_s179_claude_windows.mjs", "PROGRESS.md", "tmp-leak.txt"]` where `tmp-leak.txt` contains a synthetic `oc_sk_` + 40 chars.

Result: `ok=false`, findings: `tmp-leak.txt:1 opencode-key-shape (secret)`, `PROGRESS.md:null dump-path (path)`. Lines 39/167/168 of the proof fixture are suppressed by `s179-proof-keys`; no key value appears in the output.

## Consumers

- `bridge\_audit_secret_scan.mjs`: thin wrapper that imports `scanPublishSet`, preserves the old `file:line rule` + `scanned=/hits=` output, and exits on any finding.
- `bridge\_proof_publish_gate.mjs`: red-first proof, drives the API in a temp sandbox.
- Coordinator at publication time: runs `git add -A --dry-run | node bridge\_audit_secret_scan.mjs` and a full-history scan separately (history scrub is I7 idea 3 and is explicitly out of scope for this gate).
