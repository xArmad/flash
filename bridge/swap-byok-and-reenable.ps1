# Rebuild is assumed done. Swap the vendor exe, restart byok, re-enable takeover.
# Must run under intentional-close (outside Cursor's tree): restarting byok with
# takeover already true rewrites http.proxy and taskkill /T Cursor.exe.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$result = Join-Path $root "swap-byok-result.txt"
$vendor = Join-Path $root "vendor\cursor-byok\cursor-byok-desktop.exe"
$built = "C:\Users\armad\Documents\reversecursor\cursor-byok\target\debug\cursor-byok-desktop.exe"
$db = Join-Path $env:USERPROFILE ".cursor-byok-v3\cursor-byok.db"

function Write-Result([string[]]$lines) {
    $lines | Set-Content -LiteralPath $result -Encoding utf8
}

try {
    if (-not (Test-Path -LiteralPath $built)) { throw "built exe missing: $built" }
    python -c "p=r'$built'; d=open(p,'rb').read(); assert b'<ui_element xpath=' in d; assert b'127.0.0.1:1420' not in d"

    Stop-Process -Name cursor-byok-desktop -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Copy-Item -LiteralPath $built -Destination $vendor -Force

    $cmd = "`"$vendor`" --autostart"
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
    if ($created.ReturnValue -ne 0) { throw "failed to start byok: $($created.ReturnValue)" }

    $deadline = (Get-Date).AddSeconds(30)
    $proxyPort = $null
    $servicePort = $null
    do {
        Start-Sleep -Seconds 1
        $p = Get-Process -Name cursor-byok-desktop -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $listens = @(Get-NetTCPConnection -State Listen -OwningProcess $p.Id -ErrorAction SilentlyContinue)
            $proxyListen = $listens | Where-Object { $_.LocalPort -eq 54370 } | Select-Object -First 1
            $serviceListen = $listens | Where-Object { $_.LocalPort -ne 54370 } | Select-Object -First 1
            if ($proxyListen -and $serviceListen) {
                $proxyPort = 54370
                $servicePort = $serviceListen.LocalPort
                break
            }
        }
    } while ((Get-Date) -lt $deadline)
    if (-not $proxyPort -or -not $servicePort) { throw "byok did not listen on proxy 54370 and a service port" }

    $health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health" -TimeoutSec 5
    if ($health.model -ne "deepseek-v4.1-flash") { throw "slot model mismatch" }

    $status = Invoke-RestMethod -Method PUT -Uri "http://127.0.0.1:$servicePort/__byok-api__/api/harness/cursor/enabled" -ContentType "application/json" -Body '{"enabled":true}' -TimeoutSec 60

    $proxyDeadline = (Get-Date).AddSeconds(45)
    $proxy = $null
    $cursorGone = $false
    do {
        Start-Sleep -Seconds 1
        $cursorGone = -not [bool](Get-Process -Name Cursor -ErrorAction SilentlyContinue | Select-Object -First 1)
        try {
            $settings = Get-Content -LiteralPath (Join-Path $env:APPDATA "Cursor\User\settings.json") -Raw | ConvertFrom-Json
            $proxy = $settings.'http.proxy'
        } catch { $proxy = $null }
        if ($cursorGone -and $proxy) { break }
    } while ((Get-Date) -lt $proxyDeadline)

    if (-not $proxy) { throw "http.proxy missing after enable" }
    if (-not $cursorGone) {
        & taskkill /F /T /IM Cursor.exe | Out-Null
        Start-Sleep -Seconds 2
    }

    Write-Result @(
        "finished=$(Get-Date -Format o)"
        "service_port=$servicePort"
        "proxy_port=$proxyPort"
        "integration=$($status.integration)"
        "proxy_url=$($status.proxy_url)"
        "cursor_proxy=$proxy"
        "byok_pid=$($created.ProcessId)"
    )
    exit 0
} catch {
    Write-Result @("finished=$(Get-Date -Format o)", "error=$($_.Exception.Message)")
    exit 1
}
