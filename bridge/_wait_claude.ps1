$ErrorActionPreference = "Continue"
$index = "C:\Users\armad\Documents\flash-testbed\public\index.html"
$sessions = "C:\Users\armad\Documents\reversecursor\bridge\pi-sessions"
for ($i = 0; $i -lt 24; $i++) {
    $html = ""
    if (Test-Path -LiteralPath $index) { $html = Get-Content -LiteralPath $index -Raw }
    $has = $html.Contains("FLASHMARK-20261025-C")
    $newest = Get-ChildItem -LiteralPath $sessions -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 2
    $names = ($newest | ForEach-Object { $_.Name + "@" + $_.LastWriteTime.ToString("HH:mm:ss") }) -join " | "
    Write-Output ("tick=" + $i + " markC=" + $has + " sessions=" + $names)
    if ($has -and $names -match "anthropic") { exit 0 }
    if ($has -and $i -ge 2) { exit 0 }
    Start-Sleep -Seconds 10
}
exit 2
