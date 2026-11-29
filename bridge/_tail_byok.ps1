$log = Join-Path $env:USERPROFILE ".cursor-byok-v3\logs\cursor-byok.2026-10-25.log"
Get-Content -LiteralPath $log -Tail 80
