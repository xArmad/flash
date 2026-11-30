# Flash recovery — 2026-10-26

The imported Cursor chat's request `8cf18290-633a-4ab2-953d-36fc66119142` reached the local BYOK route for model `95bf3354d15daa24`, then failed during Cursor Run preparation with SQLite `attempted to call begin_with at non-zero transaction depth`. It failed before the request reached the engine/DeepSeek. A read-only SQLite `quick_check` returned `ok`.

Recovery: restarted only the supervised `cursor-byok-desktop.exe` process. The supervisor brought it back as PID `2716`; Flash stayed on, the Cursor window stayed open, and the slot remained on port `8766`.

Independent post-restart Cursor proof: injected a new Agent composer and observed `provider=opencode-go`, `model=deepseek-v4.1-flash`, effort `max`, stop reason `stop`, and reply `CURSOR-RECOVERY-AFTER-DB-RESET-20261026`. The matching BYOK log records the request routed locally, the run claimed, and `outcome=Completed`. `/health` continues to report `deepseek-v4.1-flash`.

This was an operational recovery; no source, model catalog, auth, or extension files were changed.