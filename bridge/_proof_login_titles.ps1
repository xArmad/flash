$ErrorActionPreference = "Continue"
$profile = Join-Path $env:TEMP ("flash-chrome-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $profile | Out-Null
$chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$args = @(
  "--user-data-dir=$profile",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-sync",
  "--app=https://claude.ai/login"
)
Start-Process -FilePath $chrome -ArgumentList $args
Start-Sleep -Seconds 8
$titles = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty MainWindowTitle
$titles | ForEach-Object { Write-Output ("title=" + $_) }
$ours = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "chrome.exe" -and $_.CommandLine -like "*flash-chrome-*" }
Write-Output ("ourProcesses=" + @($ours).Count)
foreach ($row in @($ours)) { taskkill /PID $row.ProcessId /T /F | Out-Null }
Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue
