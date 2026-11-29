$ErrorActionPreference = "Continue"
$greet = "C:\Users\armad\Documents\flash-testbed\src\greet.mjs"
$about = "C:\Users\armad\Documents\flash-testbed\public\about.html"
$sessions = "C:\Users\armad\Documents\reversecursor\bridge\pi-sessions"
$win = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-bridge-windows\43376.json"
for ($i = 0; $i -lt 24; $i++) {
    $g = ""
    $a = ""
    if (Test-Path -LiteralPath $greet) { $g = Get-Content -LiteralPath $greet -Raw }
    if (Test-Path -LiteralPath $about) { $a = Get-Content -LiteralPath $about -Raw }
    $hasA = $g.Contains("FLASHMARK-20261025-A")
    $hasB = $a.Contains("FLASHMARK-20261025-B")
    $newest = Get-ChildItem -LiteralPath $sessions -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 3
    $names = ($newest | ForEach-Object { $_.Name + "@" + $_.LastWriteTime.ToString("HH:mm:ss") }) -join " | "
    $composer = ""
    if (Test-Path -LiteralPath $win) {
        try {
            $wj = Get-Content -LiteralPath $win -Raw | ConvertFrom-Json
            $composer = [string]$wj.lastComposerId
        } catch {}
    }
    Write-Output ("tick=" + $i + " markA=" + $hasA + " markB=" + $hasB + " composer=" + $composer + " sessions=" + $names)
    if ($hasA -and $hasB) { exit 0 }
    Start-Sleep -Seconds 10
}
exit 2
