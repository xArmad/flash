# Proves the tray app is gone and the engine is still up. Does not start a tray.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$fail = @()

$tray = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like "*flash-tray.ps1*" })
if ($tray.Count -ne 0) { $fail += "tray-process" }

$run = (Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "ReverseCursor Flash" -ErrorAction SilentlyContinue)."ReverseCursor Flash"
if ($run -like "*flash-tray*") { $fail += "startup-run" }

$prev = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& schtasks.exe /Query /TN "ReverseCursor Flash" 1>$null 2>$null
$taskExists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $prev
if ($taskExists) { $fail += "startup-task" }

foreach ($name in @("flash-tray.ps1", "flash-tray.cmd", "flash-ensure.cmd")) {
    if (Test-Path (Join-Path $root $name)) { $fail += "file-$name" }
}

$engine = Get-Content -LiteralPath (Join-Path $root "flash.ps1") -Raw
if ($engine -match "flash-tray") { $fail += "engine-mentions-tray" }

try {
    $health = Invoke-RestMethod http://127.0.0.1:8766/health -TimeoutSec 5
    if ($health.model -ne "deepseek-v4.1-flash") { $fail += "slot-model" }
} catch {
    $fail += "slot-down"
}

$cursor = @(Get-Process -Name Cursor -ErrorAction SilentlyContinue).Count
if ($cursor -lt 1) { $fail += "cursor-closed" }

@{
    ok = ($fail.Count -eq 0)
    fail = $fail
    cursor = $cursor
} | ConvertTo-Json
if ($fail.Count -ne 0) { exit 1 }
