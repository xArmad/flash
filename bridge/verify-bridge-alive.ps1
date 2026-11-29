# No kill. Confirm slot + byok are listening. Used as the Task for
# intentional-close when Cursor is already dead and we only need reopen.
$ErrorActionPreference = "Stop"
$slot = $false
$proxy = $false
$svc = $false
netstat -ano | ForEach-Object {
    if ($_ -match '127\.0\.0\.1:8766\s+\S+\s+LISTENING') { $slot = $true }
    if ($_ -match '127\.0\.0\.1:54370\s+\S+\s+LISTENING') { $proxy = $true }
    if ($_ -match '127\.0\.0\.1:56374\s+\S+\s+LISTENING') { $svc = $true }
}
"slot_8766=$slot proxy_54370=$proxy service_56374=$svc" | Tee-Object -FilePath (Join-Path $PSScriptRoot "verify-bridge-alive-result.txt")
if (-not $slot) { throw "pi-slot not listening on 8766" }
if (-not $proxy) { throw "byok proxy not listening on 54370" }
if (-not $svc) { throw "byok service not listening on 56374" }
exit 0
