$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$close = Join-Path $root "intentional-close.ps1"
$task = Join-Path $root "verify-catalog-reopen.ps1"
$prompt = Get-Content -LiteralPath (Join-Path $root "verify-catalog-reopen-prompt.txt") -Raw -Encoding utf8
$composer = "cd58ad94-c676-4d7a-b765-22858104a8a8"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $close `
    -Task $task `
    -Prompt $prompt `
    -ComposerId $composer
exit $LASTEXITCODE
