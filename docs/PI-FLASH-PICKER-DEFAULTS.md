# Pi Flash picker defaults (historical)

> **Historical, not current.** This documents the removed Pi route. The current
> engine is `bridge/provider-host.mjs`; there is no Pi and no website fallback.
>

## Effort = Pi / OpenCode Go Flash levels (not Cursor cloud)

From the installed Pi card `opencode-go` / `deepseek-v4.1-flash`:

```
thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" }
```

| Picker | Pi id | Wire on Go Flash |
| --- | --- | --- |
| **Off** (default) | `off` | thinking disabled |
| **Low** | `low` | `reasoning_effort=low` |
| **High** | `high` | `high` |
| **Max** | `max` | `max` |

Not offered: Medium, Extra High / xhigh, minimal — null on that card (no real distinct level).

`pi-slot` still starts sessions with `--thinking off`. Picker Effort is aligned to Pi names; wiring Low/High/Max through the slot is separate.

## Context / Fast

| Control | Default | Notes |
| --- | --- | --- |
| **Context** | **1M** | Real compaction threshold |
| **Fast** | **Removed** | Fake on Pi→Go (`service_tier` ignored) |
