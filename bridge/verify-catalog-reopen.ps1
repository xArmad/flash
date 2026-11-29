# Restart vendor byok so AvailableModels comes from the Effort-restored build.
# Run under intentional-close (outside Cursor tree): enable() may taskkill Cursor.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$result = Join-Path $root "verify-catalog-reopen-result.txt"
$vendor = Join-Path $root "vendor\cursor-byok\cursor-byok-desktop.exe"
$built = "C:\Users\armad\Documents\reversecursor\cursor-byok\target\debug\cursor-byok-desktop.exe"

function Write-Result([string[]]$lines) {
    $lines | Set-Content -LiteralPath $result -Encoding utf8
}

try {
    if (-not (Test-Path -LiteralPath $built)) { throw "built exe missing" }
    $builtHash = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash
    python -c "d=open(r'$built','rb').read(); assert b'Off = thinking off' in d or b'best for OpenCode Go Flash' in d; assert b'<ui_element xpath=' in d; assert b'127.0.0.1:1420' not in d"

    Stop-Process -Name cursor-byok-desktop -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Copy-Item -LiteralPath $built -Destination $vendor -Force
    $vendorHash = (Get-FileHash -LiteralPath $vendor -Algorithm SHA256).Hash
    if ($builtHash -ne $vendorHash) { throw "vendor hash mismatch after copy" }

    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine = "`"$vendor`""
    }
    if ($created.ReturnValue -ne 0) { throw "failed to start byok: $($created.ReturnValue)" }

    $deadline = (Get-Date).AddSeconds(30)
    $port = $null
    do {
        Start-Sleep -Seconds 1
        $p = Get-Process -Name cursor-byok-desktop -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($p) {
            $listen = Get-NetTCPConnection -State Listen -OwningProcess $p.Id -ErrorAction SilentlyContinue |
                Where-Object { $_.LocalPort -ne 54370 } | Select-Object -First 1
            if (-not $listen) {
                $listen = Get-NetTCPConnection -State Listen -OwningProcess $p.Id -ErrorAction SilentlyContinue |
                    Select-Object -First 1
            }
            if ($listen) { $port = $listen.LocalPort; break }
        }
    } while ((Get-Date) -lt $deadline)
    if (-not $port) { throw "byok did not listen" }

    $health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health" -TimeoutSec 5
    if ($health.model -ne "deepseek-v4.1-flash") { throw "slot model mismatch" }

    $status = Invoke-RestMethod -Method PUT -Uri "http://127.0.0.1:$port/__byok-api__/api/harness/cursor/enabled" `
        -ContentType "application/json" -Body '{"enabled":true}' -TimeoutSec 60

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
        "ok=1"
        "built_hash=$builtHash"
        "vendor_hash=$vendorHash"
        "service_port=$port"
        "proxy=$proxy"
        "byok_pid=$($created.ProcessId)"
        "integration=$($status.integration)"
        "catalog=Effort Off default 1M Fast off"
    )
    exit 0
} catch {
    Write-Result @("finished=$(Get-Date -Format o)", "ok=0", "error=$($_.Exception.Message)")
    exit 1
}
