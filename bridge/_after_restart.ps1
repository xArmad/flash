$ErrorActionPreference = "Stop"
& "C:\Users\armad\Documents\reversecursor\bridge\flash.ps1" restart-slot
if ($LASTEXITCODE -ne 0) { throw "restart-slot failed" }
$line = $null
$ready = $false
for ($try = 0; $try -lt 20; $try++) {
    $line = netstat -ano | Select-String "127.0.0.1:8766\s+.*LISTENING\s+(\d+)" | Select-Object -First 1
    if ($line) { $ready = $true; break }
    Start-Sleep -Milliseconds 500
}
if (-not $ready) { throw "slot port 8766 did not come back" }
$slotPid = [int]$line.Matches[0].Groups[1].Value
$parent = (Get-CimInstance Win32_Process -Filter "ProcessId=$slotPid").ParentProcessId
$sup = (Get-Content -LiteralPath "C:\Users\armad\Documents\reversecursor\bridge\flash-supervisor.pid").Trim()
$health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health"
Write-Output "slot=$slotPid parent=$parent supervisor=$sup model=$($health.model)"
if ($health.model -ne "deepseek-v4.1-flash") { throw "model id changed" }
if ([string]$parent -ne $sup) { throw "slot parent is not the supervisor" }
