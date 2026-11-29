$log = Join-Path $env:USERPROFILE ".cursor-byok-v3\logs\cursor-byok.2026-10-25.log"
Select-String -LiteralPath $log -Pattern "15:14:.*routing Cursor Run|15:15:.*routing Cursor Run" | ForEach-Object { $_.Line }
