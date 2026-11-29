$ErrorActionPreference = "Stop"
$built = "C:\Users\armad\Documents\reversecursor\cursor-byok\target\debug\cursor-byok-desktop.exe"
$vendor = "C:\Users\armad\Documents\reversecursor\bridge\vendor\cursor-byok\cursor-byok-desktop.exe"
$result = "C:\Users\armad\Documents\reversecursor\bridge\swap-byok-result.txt"
Copy-Item -LiteralPath $built -Destination "$built.staging" -Force
Stop-Process -Name cursor-byok-desktop -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
Copy-Item -LiteralPath $built -Destination $vendor -Force
$cmd = "`"$vendor`" --autostart"
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
$deadline = (Get-Date).AddSeconds(25)
$port = $null
do {
  Start-Sleep -Seconds 1
  $p = Get-Process -Name cursor-byok-desktop -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p) {
    $listen = Get-NetTCPConnection -State Listen -OwningProcess $p.Id -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -eq 54370 } | Select-Object -First 1
    if ($listen) { $port = 54370; break }
  }
} while ((Get-Date) -lt $deadline)
$info = Get-Item $vendor
@(
  "finished=$(Get-Date -Format o)"
  "port=$port"
  "byok_pid=$($created.ProcessId)"
  "bytes=$($info.Length)"
  "written=$($info.LastWriteTime.ToString('o'))"
) | Set-Content -LiteralPath $result -Encoding utf8
Get-Content $result
