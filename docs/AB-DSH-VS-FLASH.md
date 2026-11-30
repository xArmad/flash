# dsh vs Flash — controlled A/B

**Date:** 2026-11-12
**Task:** Fix a failing `node test.js` in a tiny cart fixture. The test asserted
`24.5 !== 24.3`; the fix had to discount before tax and format currency to two
decimals. Both arms got identical fresh copies, the same task text, the same
model snapshot, and a 10-minute cap.

- dsh: `@deepseek-ai/dsh@0.2.2-rc.1`, `--profile headless --json`, `deepseek-flash`, thinking `high`.
- Flash: installed the engine `1.4.0` through the same `RpcClient` path as the slot, `opencode-go/deepseek-v4.1-flash`, thinking `high`, the current `pi-stable-rules.md` as `customPrompt`, and the engine's built-in file/shell tools.
- The dsh arm used `DSH_PERMISSION_MODE=danger-full-access`; the the engine arm used `--approve`. Both ran only inside the fixture copy.

## Result

| | dsh | Flash |
|---|---|---|
| Outcome | **pass** | **pass** |
| Wall time | not captured | **20.1 s** |
| Tool calls | **12** | **7** |
| Final provider usage | **12,634 tokens** | **4,043 tokens** |
| Changed file | `src/cart.js` | `src/cart.js` |
| Verification | `node test.js` | `node test.js` |

Both fixed the same two defects: the discount is applied before tax, and
`formatUSD` uses `toFixed(2)`. dsh spent more calls being explicit: it listed
the directory, globbed, read the fixture repeatedly, edited twice, then
re-read to confirm. Flash read, ran the failing test, edited once, ran the
passing test.

Raw evidence: [`AB-DSH-VS-FLASH.raw.json`](./AB-DSH-VS-FLASH.raw.json) and
`bridge/_ab/results/{dsh,flash}/`. The dsh row in the raw file is from the
direct `npx` run after the original `spawnSync("npx.cmd")` launcher returned
`exitCode: null` on Windows; the runner is fixed, and the row records that its
elapsed time was not captured rather than inventing one.

## What this proves, and what it does not

It proves both harnesses can complete a small, unambiguous repair. It does
**not** show that their long-session quality is equal, and it is not evidence
that dsh is slower or worse: one fixture is not a benchmark.

The actual live failure is elsewhere and is measured: a the engine session had
**528 tool calls, 287 `bash` calls, 42 registered tools, and 3.7M chars of
context across 1,014 messages**. The small A/B cannot reproduce that. The
quality changes therefore target the conditions that produced it:

- a full agent contract instead of a 3.3K formatting footer;
- a **21-tool** model-facing allowlist, verified in the real provider request;
- per-result caps: **32K** chars for shell/search/web/MCP, **200K** for Read;
- compaction at **700K** with **350K** kept verbatim, instead of 900K/750K;
- Flash thinking defaults to **high**.

Those are verified by `_proof_s74_pipeline.mjs`, `_proof_s74_pipeline_e2e.mjs`,
`_proof_s81_compaction_policy.mjs`, and `_proof_s83_agent_profile.mjs`.
