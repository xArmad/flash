# Deploy the Flash changes that were built on 2026-10-26.
#
# Why this waits: this chat is served by the slot on 8766 and the proxy on
# 54370. Stopping either while a reply is streaming cuts the reply the owner is
# reading. The slot's own self-gate (bridge/self-gate.mjs) refuses the direct
# form for that reason. This script is the deliberate director step: it waits
# until the newest Pi session file has been untouched for 25 s, then swaps the
# proxy and restarts the slot with `flash.ps1 restart-slot`.
#
# If the sessions never go idle, it gives up and changes nothing.
$ErrorActionPreference = "Stop"

$root = "C:\Users\armad\Documents\reversecursor"
$bridge = Join-Path $root "bridge"
$log = Join-Path $bridge "flash-deploy.log"
$built = Join-Path $root "cursor-byok\target\debug\cursor-byok-desktop.exe"
$vendor = Join-Path $bridge "vendor\cursor-byok\cursor-byok-desktop.exe"
$sessions = Join-Path $bridge "pi-sessions"

function Note($line) {
    $stamp = (Get-Date).ToString("o")
    Add-Content -LiteralPath $log -Value "$stamp $line"
}

function NewestSessionAge {
    $newest = Get-ChildItem -LiteralPath $sessions -Filter "*.jsonl" |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if (-not $newest) { return 3600 }
    return ((Get-Date) - $newest.LastWriteTime).TotalSeconds
}

Note "deploy start pid=$PID"

# A slot that does not pass these checks must not be restarted. The 00:02
# restart shipped a temporal-dead-zone crash in handleChat and every chat
# failed until the code was fixed. Refuse before stopping anything.
Push-Location $bridge
try {
    node --check flash-supervisor.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: flash-supervisor syntax failed"; exit 6 }
    node --check pi-slot.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: pi-slot syntax failed"; exit 6 }
    node --check live-turn.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: live-turn syntax failed"; exit 6 }
    node _proof_slot_order.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: slot order guard failed"; exit 7 }
    node _proof_turn_deadline.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: turn deadline proof failed"; exit 7 }
    # The ticket model decides which order owns the cook. A queued turn that
    # takes it back from a newer order, or a tool delivery that cannot share the
    # cook, drops the customer's text or jams the chat on a tool call.
    node _proof_queued_order.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: queued order guard failed"; exit 7 }
    node _proof_retry_join.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: join and delivery proof failed"; exit 7 }
    # The real chat path on a spare port. This is the check that would have
    # caught the temporal-dead-zone crash before it ever reached the live chat.
    node _smoke_slot.mjs
    if ($LASTEXITCODE -ne 0) { Note "preflight: staging chat smoke failed"; exit 8 }
}
finally {
    Pop-Location
}
Note "preflight ok"

# Minimum settle time: the reply that launched this script must be on screen.
Start-Sleep -Seconds 90

$deadline = (Get-Date).AddMinutes(20)
while ((NewestSessionAge) -lt 25) {
    if ((Get-Date) -gt $deadline) {
        Note "no idle window within 20 min; nothing changed"
        exit 2
    }
    Start-Sleep -Seconds 10
}

$age = [math]::Round((NewestSessionAge), 1)
Note "idle: newest session ${age}s old"

if (-not (Test-Path -LiteralPath $built)) {
    Note "built binary missing: $built"
    exit 3
}

$builtHash = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash

Get-Process -Name cursor-byok-desktop -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 800

$copied = $false
for ($try = 0; $try -lt 10; $try++) {
    try {
        Copy-Item -LiteralPath $built -Destination $vendor -Force
        $copied = $true
        break
    } catch {
        Start-Sleep -Milliseconds 600
    }
}
if (-not $copied) {
    Note "could not replace the proxy exe"
    exit 4
}

$vendorHash = (Get-FileHash -LiteralPath $vendor -Algorithm SHA256).Hash
Note "proxy copied hash=$($vendorHash.Substring(0, 16)) match=$($vendorHash -eq $builtHash)"

# Keep a rollback target that is proven to serve chats. The file being
# deployed is not a rollback: restoring it would put the same bytes back.
# `pi-slot.mjs` is not the only slot source: it imports `live-turn.mjs`, and a
# failed canary caused by the ticket model would come back with only the slot
# file restored. Both files roll back together. Only the `.good` set is a
# target; the old `.prev` copies were never restored and are forbidden by
# AGENTS.md (git is the history).
$goodSlot = Join-Path $bridge "pi-slot.good.mjs"
$goodLiveTurn = Join-Path $bridge "live-turn.good.mjs"
$rollback = $null
if (Test-Path -LiteralPath $goodSlot) {
    $rollback = $goodSlot
    Note "rollback target: pi-slot.good.mjs"
}
else {
    Note "no known-good slot yet; a failed canary cannot roll back"
}
$liveRollback = $null
if (Test-Path -LiteralPath $goodLiveTurn) {
    $liveRollback = $goodLiveTurn
    Note "rollback target: live-turn.good.mjs"
}
else {
    Note "no known-good live-turn yet; a failed canary cannot roll back the ticket model"
}

function Restore-SlotFiles() {
    if ($rollback) {
        Copy-Item -LiteralPath $rollback -Destination (Join-Path $bridge "pi-slot.mjs") -Force
    }
    if ($liveRollback) {
        Copy-Item -LiteralPath $liveRollback -Destination (Join-Path $bridge "live-turn.mjs") -Force
    }
}

& (Join-Path $bridge "flash.ps1") restart-slot
Note "restart-slot exit=$LASTEXITCODE"

$healthy = $false
for ($try = 0; $try -lt 40; $try++) {
    Start-Sleep -Milliseconds 500
    try {
        $body = (Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:8766/health" -TimeoutSec 3).Content
        $data = $body | ConvertFrom-Json
        if ($data.model -eq "deepseek-v4.1-flash") {
            $healthy = $true
            $slotMtime = (Get-Item -LiteralPath (Join-Path $bridge "pi-slot.mjs")).LastWriteTime.ToUniversalTime().ToString("o")
            Note "health model=$($data.model) revision=$($data.revision) disk=$slotMtime"
            break
        }
    } catch {
        # the new slot is not listening yet
    }
}
if (-not $healthy) {
    if ($rollback -or $liveRollback) {
        Note "health did not come back; restoring the known-good slot files"
        Restore-SlotFiles
        & (Join-Path $bridge "flash.ps1") restart-slot
        Note "rollback restart-slot exit=$LASTEXITCODE"
        exit 5
    }
    Note "health did not come back and there is no known-good slot; leaving the file for inspection"
    exit 5
}

# A health check does not touch handleChat. The canary sends a real order; if
# it fails, the known-good slot goes back and the slot restarts again.
Push-Location $bridge
try {
    node _canary_live.mjs
    if ($LASTEXITCODE -ne 0) {
        if ($rollback -or $liveRollback) {
            Note "live canary failed; restoring the known-good slot files"
            Restore-SlotFiles
            & (Join-Path $bridge "flash.ps1") restart-slot
            Note "rollback restart-slot exit=$LASTEXITCODE"
            exit 9
        }
        Note "live canary failed and there is no known-good slot; leaving the file for inspection"
        exit 9
    }
}
finally {
    Pop-Location
}
Copy-Item -LiteralPath (Join-Path $bridge "pi-slot.mjs") -Destination $goodSlot -Force
Copy-Item -LiteralPath (Join-Path $bridge "live-turn.mjs") -Destination $goodLiveTurn -Force
Note "canary ok; known-good updated (pi-slot.mjs, live-turn.mjs)"

$proxyPid = (Get-NetTCPConnection -State Listen -LocalPort 54370 -ErrorAction SilentlyContinue |
    Select-Object -First 1).OwningProcess
Note "deploy done proxy=$proxyPid"
exit 0
