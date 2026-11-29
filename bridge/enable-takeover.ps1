# Enables cursor-byok takeover. intentional-close.ps1 must already be on screen.
# Reads service_port from the local db. Does not print keys. Does not touch state.vscdb.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$result = Join-Path $root "enable-takeover-result.txt"
$db = Join-Path $env:USERPROFILE ".cursor-byok-v3\cursor-byok.db"
$py = Join-Path $env:TEMP "reversecursor-enable-takeover-port.py"

function Write-Result([string[]]$lines) {
    $lines | Set-Content -LiteralPath $result -Encoding utf8
}

try {
    @"
import sqlite3
con = sqlite3.connect(r"$db")
ports = con.execute(
    "SELECT value_json FROM service_settings WHERE setting_key = 'network_ports'"
).fetchone()
if not ports:
    raise SystemExit("network_ports missing")
import json
print(json.loads(ports[0])["service_port"])
"@ | Set-Content -LiteralPath $py -Encoding utf8
    $port = (python $py).Trim()
    if (-not $port) { throw "service_port missing" }

    $health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health" -TimeoutSec 5
    if ($health.model -ne "deepseek-v4.1-flash" -or $health.provider -ne "opencode-go") {
        throw "pi-slot is not on deepseek-v4.1-flash / opencode-go"
    }

    $uri = "http://127.0.0.1:$port/__byok-api__/api/harness/cursor/enabled"
    $status = Invoke-RestMethod -Method PUT -Uri $uri -ContentType "application/json" -Body '{"enabled":true}' -TimeoutSec 60

    $deadline = (Get-Date).AddSeconds(45)
    $proxy = $null
    $cursorGone = $false
    do {
        Start-Sleep -Seconds 1
        $cursorGone = -not [bool](Get-Process -Name Cursor -ErrorAction SilentlyContinue | Select-Object -First 1)
        try {
            $settings = Get-Content -LiteralPath (Join-Path $env:APPDATA "Cursor\User\settings.json") -Raw -ErrorAction Stop | ConvertFrom-Json
            $proxy = $settings.'http.proxy'
        } catch {
            $proxy = $null
        }
        if ($cursorGone -and $proxy) { break }
    } while ((Get-Date) -lt $deadline)

    if (-not $proxy) { throw "http.proxy was not written" }
    if (-not $cursorGone) {
        & taskkill /F /T /IM Cursor.exe | Out-Null
        Start-Sleep -Seconds 2
        $cursorGone = -not [bool](Get-Process -Name Cursor -ErrorAction SilentlyContinue | Select-Object -First 1)
    }

    @"
import sqlite3
con = sqlite3.connect(r"$db")
print(con.execute(
    "SELECT value_json FROM service_settings WHERE setting_key = 'network_ports'"
).fetchone()[0])
"@ | Set-Content -LiteralPath $py -Encoding utf8
    $ports = (python $py).Trim()

    Write-Result @(
        "finished=$(Get-Date -Format o)"
        "service_port=$port"
        "integration=$($status.integration)"
        "settings_applied=$($status.settings_applied)"
        "proxy_url=$($status.proxy_url)"
        "cursor_proxy=$proxy"
        "cursor_gone=$cursorGone"
        "network_ports=$ports"
        "slot_model=$($health.model)"
    )
    exit 0
} catch {
    Write-Result @(
        "finished=$(Get-Date -Format o)"
        "error=$($_.Exception.Message)"
    )
    exit 1
}
