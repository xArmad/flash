# Reopen Cursor and inject a continue prompt. No takeover kill.
# Always launch THIS file via spawn-outside-cursor.ps1 so it survives
# if the agent shell dies with Cursor.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$close = Join-Path $root "intentional-close.ps1"
$task = Join-Path $root "verify-bridge-alive.ps1"
$promptPath = Join-Path $root "reopen-continue-prompt.txt"
$prompt = (Get-Content -LiteralPath $promptPath -Raw -Encoding utf8).Trim()
# Current Agents Window chat that asked for reopen (not the older 7eec composer).
$composer = "cd58ad94-c676-4d7a-b765-22858104a8a8"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $close `
    -Task $task `
    -Prompt $prompt `
    -ComposerId $composer
exit $LASTEXITCODE
