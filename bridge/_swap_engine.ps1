# Retired 2026-11-18 (§178).
#
# This script killed the engine with `Stop-Process -Force` and copied the new
# binary over it with no idle check. That is the shape that killed the engine
# eight times on 2026-11-17 (flash-supervisor.log 12:04, 12:09, 12:13, 12:16,
# 16:07, 16:13, 17:07 x2), every time with turns and subagents in flight.
#
# Use the idle-gated swap instead. It stages the binary, waits until the engine
# reports no provider call in flight (and the provider host no open turn), then
# stops and replaces it, and gives up with an ALERT line after its ceiling
# instead of cutting a chat:
#
#   Start-Process -WindowStyle Hidden -FilePath node -ArgumentList `
#     'C:\Users\armad\Documents\reversecursor\bridge\_swap_engine_idle.mjs'
$ErrorActionPreference = "Stop"
Write-Output "retired: use bridge\_swap_engine_idle.mjs (idle-gated, never forces); see docs/CHANGES.md §178"
exit 64
