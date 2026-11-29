$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$close = Join-Path $root "intentional-close.ps1"
$task = Join-Path $root "swap-byok-and-reenable.ps1"
$prompt = Get-Content -LiteralPath (Join-Path $root "swap-byok-prompt.txt") -Raw -Encoding utf8
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $close -Task $task -Prompt $prompt
exit $LASTEXITCODE
