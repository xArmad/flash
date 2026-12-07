# Self-heal for Flash: run by the Windows Task Scheduler (never a node.exe process, so
# `taskkill /F /IM node.exe` cannot kill it). Checks the three things a turn needs and
# starts whatever is missing. Also points Cursor at the port the engine actually bound,
# because the engine takes 54370 when it is free and another port when it is not.
#
# Every run writes one line to bridge\flash-selfheal.log, so a recovery is on the record.
param(
    [int]$EnginePort = 0,
    [switch]$Quiet
)

$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $root "flash-selfheal.log"
$lockFile = Join-Path $root "flash-selfheal.lock"
$script:didWork = $false

function Write-Line([string]$text) {
    $line = "{0} {1}" -f (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"), $text
    Add-Content -Path $log -Value $line
    if (-not $Quiet) { Write-Output $line }
}

function Test-Listening([int]$port) {
    if ($port -le 0) { return $false }
    $hit = netstat -ano | Select-String ("127\.0\.0\.1:{0}\s+\S+\s+LISTENING" -f $port)
    return [bool]$hit
}

function Get-Json([string]$url) {
    try { return Invoke-RestMethod -Uri $url -TimeoutSec 4 } catch { return $null }
}

# One healer at a time; the checks are cheap, so a skipped run is harmless.
if (Test-Path -LiteralPath $lockFile) {
    $age = (Get-Date) - (Get-Item -LiteralPath $lockFile).LastWriteTime
    if ($age.TotalMinutes -lt 3) { exit 0 }
}
Set-Content -LiteralPath $lockFile -Value (Get-Date).ToString("o")

try {
    # The engine's own service port, so this works even if the proxy port moved.
    $servicePort = 55613
    if (Test-Path (Join-Path $root "flash-engine-state.json")) {
        $state = Get-Content (Join-Path $root "flash-engine-state.json") -Raw | ConvertFrom-Json
        if ($state.service_port -gt 0) { $servicePort = [int]$state.service_port }
    }

    $supervisor = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -match "flash-supervisor\.mjs" } |
        Select-Object -First 1
    $hostUp = Test-Listening 8766
    $engineUp = Test-Listening $servicePort
    $proxyPorts = Get-Json ("http://127.0.0.1:{0}/__byok-api__/api/settings/ports" -f $servicePort)

    $issues = @()
    if (-not $supervisor) { $issues += "supervisor gone" }
    if (-not $hostUp) { $issues += "provider host gone" }
    if (-not $engineUp) { $issues += "engine gone" }

    if ($issues.Count -gt 0) {
        Write-Line ("healing: {0}" -f ($issues -join ", "))
        $script:didWork = $true
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root "flash.ps1") ensure 2>&1 |
            ForEach-Object { Write-Line ("  ensure: {0}" -f $_) }
    }

    # §Cursor-update 2026-12-06: a Cursor update wipes .cursor\extensions (the
    # Flash folder and extensions.json), and with them the pill and controls.
    # While Flash is on, rebuild both from this install. The node module waits
    # for every Cursor window to exit first (a running window rewrites the old
    # registry from memory and would undo it), up to 15 minutes. Flash off means
    # the owner is not using it, so nothing is started.
    if (Test-Path -LiteralPath (Join-Path $root "flash.on")) {
        $linkScript = Join-Path $root "flash-extension-link.mjs"
        if (Test-Path -LiteralPath $linkScript) {
            $probe = & node --no-warnings $linkScript --json 2>$null | Select-Object -Last 1 | ConvertFrom-Json
            if ($probe -and $probe.state -ne "linked") {
                Write-Line ("extension link is {0}; repairing when Cursor exits" -f $probe.state)
                $repaired = & node --no-warnings $linkScript --apply --wait-lock --wait-ms 240000 --json 2>$null | Select-Object -Last 1 | ConvertFrom-Json
                if ($repaired) { Write-Line ("extension link now {0}" -f $repaired.state) }
                $script:didWork = $true
            }
        }
    }

    # Point Cursor at the port the engine is actually listening on. Without this, an
    # engine that restarted on a different port leaves every chat "reconnecting".    $liveProxy = 0
    if ($proxyPorts -and $proxyPorts.proxy_port -gt 0) { $liveProxy = [int]$proxyPorts.proxy_port }
    if ($liveProxy -gt 0) {
        $settingsPath = Join-Path $env:APPDATA "Cursor\User\settings.json"
        if (Test-Path -LiteralPath $settingsPath) {
            try {
                $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
                $wanted = "http://127.0.0.1:$liveProxy"
                if ([string]$settings.'http.proxy' -ne $wanted) {
                    Write-Line ("cursor proxy {0} -> {1}" -f $settings.'http.proxy', $wanted)
                    $settings | Add-Member -NotePropertyName 'http.proxy' -NotePropertyValue $wanted -Force
                    $settings | Add-Member -NotePropertyName 'http.proxyKerberosServicePrincipal' -NotePropertyValue $wanted -Force
                    $settings | Add-Member -NotePropertyName 'http.proxySupport' -NotePropertyValue "on" -Force
                    $settings | ConvertTo-Json -Depth 32 | Set-Content -LiteralPath $settingsPath -Encoding utf8
                    $script:didWork = $true
                }
            } catch {
                Write-Line ("could not read or rewrite Cursor settings: {0}" -f $_.Exception.Message)
            }
        }
    }

    if (-not $script:didWork) { Write-Line "healthy" }
} finally {
    Remove-Item -LiteralPath $lockFile -Force
}
