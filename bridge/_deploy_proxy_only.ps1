# Swap only the proxy exe, never the provider host.
#
# The retry classification lives in the proxy. Restarting the host for it would
# risk the chat path for no benefit. This stops only `cursor-byok-desktop`, puts
# the previous exe back if the new one does not open 54370, and never touches
# the host. The supervisor restarts the proxy in 2 s.
$ErrorActionPreference = "Stop"

$root = "C:\Users\armad\Documents\reversecursor"
$bridge = Join-Path $root "bridge"
$log = Join-Path $bridge "flash-proxy-deploy.log"
$built = Join-Path $root "cursor-byok\target\debug\cursor-byok-desktop.exe"
$vendor = Join-Path $bridge "vendor\cursor-byok\cursor-byok-desktop.exe"
$backup = Join-Path $bridge "vendor\cursor-byok\cursor-byok-desktop.prev.exe"

function Note($line) {
    Add-Content -LiteralPath $log -Value "$((Get-Date).ToString("o")) $line"
}

function ProxyListening {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort 54370 -ErrorAction SilentlyContinue |
        Select-Object -First 1)
}

# §79: the §77 oracle. Every chat turn runs through a provider transport, and
# the host's /health.busy lists the chats mid-turn (the transport's own request
# registry). "unknown" means a host without the field, "unreachable" a host too
# busy to answer in 10 s; both are treated as busy, so a deploy never cuts a
# reply on a guess.
function BusyChats {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:8766/health" -TimeoutSec 10
    }
    catch {
        return "unreachable"
    }
    if ($null -eq $health.PSObject.Properties["busy"]) { return "unknown" }
    return @($health.busy)
}

Note "proxy deploy start pid=$PID"

if (-not (Test-Path -LiteralPath $built)) {
    Note "built binary missing"
    exit 3
}
$builtHash = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash

# Let the reply that launched this settle, then wait for an idle chat.
Start-Sleep -Seconds 60
$deadline = (Get-Date).AddMinutes(20)
$lastNote = Get-Date
while ($true) {
    $busy = BusyChats
    $idle = -not ($busy -is [string]) -and $busy.Count -eq 0
    if ($idle) { break }
    if ((Get-Date) -gt $deadline) {
        Note "no idle window; nothing changed busy=$(if ($busy -is [string]) { $busy } else { ($busy | ConvertTo-Json -Compress) })"
        exit 2
    }
    if (((Get-Date) - $lastNote).TotalSeconds -ge 60) {
        Note "waiting: busy=$(if ($busy -is [string]) { $busy } else { ($busy | ForEach-Object { $_.session }) -join ',' })"
        $lastNote = Get-Date
    }
    Start-Sleep -Seconds 5
}
Note "idle: busy=$(if ($busy -is [string]) { $busy } else { $busy.Count })"

if (Test-Path -LiteralPath $vendor) {
    Copy-Item -LiteralPath $vendor -Destination $backup -Force
    Note "backup hash=$((Get-FileHash -LiteralPath $backup -Algorithm SHA256).Hash.Substring(0, 16))"
}

Get-Process -Name cursor-byok-desktop -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 800

$copied = $false
for ($try = 0; $try -lt 10; $try++) {
    try {
        Copy-Item -LiteralPath $built -Destination $vendor -Force
        $copied = $true
        break
    }
    catch {
        Start-Sleep -Milliseconds 600
    }
}
if (-not $copied) {
    Note "could not replace the proxy exe"
    exit 4
}
$vendorHash = (Get-FileHash -LiteralPath $vendor -Algorithm SHA256).Hash
Note "proxy copied hash=$($vendorHash.Substring(0, 16)) match=$($vendorHash -eq $builtHash)"

$up = $false
for ($try = 0; $try -lt 40; $try++) {
    Start-Sleep -Milliseconds 500
    if (ProxyListening) {
        $up = $true
        break
    }
}
if (-not $up) {
    Note "54370 did not come back; restoring the previous proxy"
    if (Test-Path -LiteralPath $backup) {
        Copy-Item -LiteralPath $backup -Destination $vendor -Force
        for ($try = 0; $try -lt 40; $try++) {
            Start-Sleep -Milliseconds 500
            if (ProxyListening) { break }
        }
    }
    exit 5
}

$proxyPid = (Get-NetTCPConnection -State Listen -LocalPort 54370 -ErrorAction SilentlyContinue |
    Select-Object -First 1).OwningProcess
Note "proxy deploy done pid=$proxyPid"
exit 0
