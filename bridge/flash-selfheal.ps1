# Self-heal for Flash, run once a minute by the Windows Task Scheduler (never a
# node.exe process, so "taskkill /F /IM node.exe" cannot kill it). Starts what a
# turn needs and is missing, and points Cursor at the port the engine bound.
#
# A run that found something wrong writes it to bridge\flash-selfheal.log.
param([switch]$Quiet)

$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $root "flash-selfheal.log"
$lockFile = Join-Path $root "flash-selfheal.lock"

function Write-Line([string]$text) {
    $line = "{0} {1}" -f (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"), $text
    Add-Content -Path $log -Value $line
    if (-not $Quiet) { Write-Output $line }
}

function Test-Listening([int]$port) {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
}

# The engine takes other ports when its usual ones are busy and records which.
# A fixed number here logged "engine gone" 3,947 times beside a healthy engine.
function Get-EnginePorts {
    return & node --no-warnings (Join-Path $root "engine-port.mjs") 2>$null | Select-Object -Last 1 | ConvertFrom-Json
}

# Off means the owner is not using Flash: there is nothing to heal.
if (-not (Test-Path -LiteralPath (Join-Path $root "flash.on"))) { exit 0 }

# One healer at a time; the checks are cheap, so a skipped run is harmless.
if (Test-Path -LiteralPath $lockFile) {
    $age = (Get-Date) - (Get-Item -LiteralPath $lockFile).LastWriteTime
    if ($age.TotalMinutes -lt 3) { exit 0 }
}
Set-Content -LiteralPath $lockFile -Value (Get-Date).ToString("o")

try {
    $script = (Join-Path $root "flash-supervisor.mjs").ToLowerInvariant()
    $supervisor = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($script) } |
        Select-Object -First 1
    $ports = Get-EnginePorts

    $issues = @()
    if (-not $supervisor) { $issues += "supervisor gone" }
    if (-not (Test-Listening 8766)) { $issues += "provider host gone" }
    if (-not (Test-Listening $ports.service)) { $issues += "engine gone" }

    if ($issues.Count -gt 0) {
        Write-Line ("healing: {0}" -f ($issues -join ", "))
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root "flash.ps1") ensure 2>&1 |
            ForEach-Object { Write-Line ("  ensure: {0}" -f $_) }
        $ports = Get-EnginePorts
    }

    # Cursor update 2026-12-06: an update wipes .cursor\extensions (the Flash
    # folder and extensions.json), and with them the pill and the controls. The
    # node module waits for every Cursor window to exit first, because a running
    # window rewrites the old registry from memory and would undo the repair.
    $linkScript = Join-Path $root "flash-extension-link.mjs"
    if (Test-Path -LiteralPath $linkScript) {
        $probe = & node --no-warnings $linkScript --json 2>$null | Select-Object -Last 1 | ConvertFrom-Json
        if ($probe -and $probe.state -ne "linked") {
            Write-Line ("extension link is {0}; repairing when Cursor exits" -f $probe.state)
            $repaired = & node --no-warnings $linkScript --apply --wait-lock --wait-ms 240000 --json 2>$null | Select-Object -Last 1 | ConvertFrom-Json
            if ($repaired) { Write-Line ("extension link now {0}" -f $repaired.state) }
        }
    }

    # An engine that came back on another port leaves every chat "reconnecting"
    # until Cursor's own setting names that port.
    $settingsPath = Join-Path $env:APPDATA "Cursor\User\settings.json"
    if ((Test-Listening $ports.proxy) -and (Test-Path -LiteralPath $settingsPath)) {
        try {
            # Windows PowerShell's Get-Content reads UTF-8 without a BOM as ANSI
            # and would break every accented character in the settings.
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            $settings = [System.IO.File]::ReadAllText($settingsPath, $utf8) | ConvertFrom-Json -ErrorAction Stop
            $wanted = "http://127.0.0.1:{0}" -f $ports.proxy
            if ($settings -and [string]$settings.'http.proxy' -ne $wanted) {
                Write-Line ("cursor proxy {0} -> {1}" -f $settings.'http.proxy', $wanted)
                $settings | Add-Member -NotePropertyName 'http.proxy' -NotePropertyValue $wanted -Force
                $settings | Add-Member -NotePropertyName 'http.proxyKerberosServicePrincipal' -NotePropertyValue $wanted -Force
                $settings | Add-Member -NotePropertyName 'http.proxySupport' -NotePropertyValue "on" -Force
                [System.IO.File]::WriteAllText($settingsPath, ($settings | ConvertTo-Json -Depth 32), $utf8)
            }
        } catch {
            Write-Line ("could not read or rewrite Cursor settings: {0}" -f $_.Exception.Message)
        }
    }
} finally {
    Remove-Item -LiteralPath $lockFile -Force
}
