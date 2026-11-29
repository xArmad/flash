# One-click launcher so Start-Process has no long quoted prompt.
# Starts intentional-close with enable-takeover as the task.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$close = Join-Path $root "intentional-close.ps1"
$task = Join-Path $root "enable-takeover.ps1"
$promptPath = Join-Path $root "enable-takeover-prompt.txt"
$prompt = Get-Content -LiteralPath $promptPath -Raw -Encoding utf8
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $close -Task $task -Prompt $prompt
exit $LASTEXITCODE
