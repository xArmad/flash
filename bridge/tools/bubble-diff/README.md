# bubble-diff

Compares how Cursor stored tool calls for a native chat and a Flash chat. The source is the bubbles in `%APPDATA%\Cursor\User\globalStorage\state.vscdb` (`cursorDiskKV` keys `bubbleId:<composerId>:<bubbleId>`). That is the UI record, not a proof script that talks to the proxy and skips Cursor, and not the `ExecServerMessage` envelope on the RunSSE stream. Each `toolFormerData.toolCallBinary` is decoded as `agent.v1.ToolCall` from `cursor-byok/protocols/cursor/agent_v1.proto`. Unknown wire fields stay in the report as `field_<number>` (native ShellArgs field 23 is a UUID the checked-in proto does not name).

The database is about 138GB. The script opens it with a `file:...?mode=ro` URI and `PRAGMA query_only = ON`. It does not copy the file. `immutable=1` is the wrong flag here: it ignores the WAL, so bubbles Cursor has not checkpointed disappear. SQLite `json_extract` returns `toolFormerData` and the nonempty top-level keys. Node never sees the full bubble blob.

## Run

From this folder (Node 24, `node:sqlite`, no extra install once `node_modules` exists):

```powershell
node bubble-diff.mjs
node bubble-diff.mjs --tool shell
node bubble-diff.mjs --since 2026-10-23T18:00:00Z
node bubble-diff.mjs --native <composerId> --flash <composerId> --limit 50
```

Defaults:

- `--native` `3d692101-3e9d-4ba5-a69d-7d42457788be` (pre-proxy Grok chat "Audit broken pages, fix system", last updated 2026-10-21). A later chat whose `modelConfig.modelName` still says `grok-4.7` may have been rewritten onto the Flash channel. Do not treat that as native.
- `--flash` `d0c24651-0dd5-43b1-8da2-9bae1133dccb` (Gymrat, model hash `95bf3354d15daa24`).
- `--tool` `all` (`shell`, `edit`, `read`, `grep`, `glob`, `ls`, `todo`).
- `--since` ISO timestamp. Drops Flash bubbles with a missing or earlier `createdAt`. Native is never filtered. Use this after a proxy fix so the Flash side is only bubbles produced after the fix.
- `--limit N` keeps the N most recent calls of each tool on each side, after classification.

A full run of the two default chats is a few seconds on a warm cache and should stay under a minute cold. PowerShell 5.1: chain with `;`, not `&&`.

If `node_modules` is missing: `npm install` in this folder only. That installs `protobufjs`. Do not install it at the repo root. The Google stubs `agent_v1.proto` imports live in `proto/google/protobuf/` because protobufjs does not ship `struct.proto` or `empty.proto`.

## What the report means

For each tool: how many calls set each proto field (args, result, options, `parsing_result`, nested messages), a typical value (bools and small enums as a distribution; strings as length plus an example), then a DIFF of fields only one side sets and of low-cardinality values that disagree (`close_stdin`, `timeout_behavior`, `background_reason`, `exit_code`, tool-id shape). Timestamps, pids, commands, and other high-cardinality strings are in the frequency table and are left out of the mismatch list.

The same shape is printed for `toolFormerData` siblings (`params`, `additionalData`, `status`, tool enum, tool-id shape) and for nonempty bubble keys. When one side has zero calls of that tool, the DIFF does not repeat every field; the frequency table still lists them.

`toolCallId.shape` `newline-pair` is the native `call-<uuid>-N` plus a newline plus `fc_<uuid>_N`. `call_underscore` is the Flash `call_…` id.
