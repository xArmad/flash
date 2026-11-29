# RECOVER-FLASH: one thing to run when Flash is stuck or broken.
#
#   Double-click RECOVER-FLASH.cmd, or in PowerShell:
#   powershell -NoProfile -ExecutionPolicy Bypass -File RECOVER-FLASH.ps1
#   ... -DryRun     shows what it would do and changes nothing
#
# Owner 2026-10-28: "if it breaks I have no other method to fix the chat/the
# extension, i'm not an engineer". This needs no other AI and no typing.
#
# It goes from gentlest to strongest and stops as soon as Flash is healthy:
#   1. Flash is off or down        -> flash.ps1 on
#   2. Flash looks up but is stuck -> flash.ps1 restart-slot (only the slot)
#   3. Still not healthy           -> save the current files to
#      bridge\recover-backups\<time>, put back the last known-good copies
#      (*.good.mjs, written only after a passing live canary), flash.ps1 on
# It never closes Cursor, never reloads a window, never touches a login file,
# and never deletes anything: the files it replaces are kept in the backup.

param([switch]$DryRun)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridge = Join-Path $root "bridge"
$flashPs1 = Join-Path $bridge "flash.ps1"
$logFile = Join-Path $bridge "flash-recover.log"
# Each live file and its known-good copy.
$modules = @("pi-slot", "live-turn", "claude-secret", "event-loop-watch", "flash-supervisor")

function Say([string]$Text) {
    Write-Host $Text
    try { Add-Content -LiteralPath $logFile -Value "$((Get-Date).ToUniversalTime().ToString('o')) $Text" } catch {}
}

function Invoke-Flash([string]$Action) {
    if ($DryRun) { Say "  (dry run) would run: flash.ps1 $Action"; return 0 }
    & powershell -NoProfile -ExecutionPolicy Bypass -File $flashPs1 $Action | Out-Null
    return $LASTEXITCODE
}

function Get-FlashStatus {
    try {
        $raw = & powershell -NoProfile -ExecutionPolicy Bypass -File $flashPs1 status
        return ($raw | Out-String | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Test-FlashHealthy {
    $s = Get-FlashStatus
    if (-not $s) { return $false }
    return ($s.switch -eq "on") -and ($s.supervisor -ne 0) -and $s.slot -and $s.proxyPort -and $s.servicePort
}

function Wait-Healthy([int]$Seconds) {
    # A dry run cannot wait for a restart it did not do, so it walks on to show
    # every later step.
    if ($DryRun) { Say "  (dry run) a real run would wait up to $Seconds s here and stop if Flash is healthy"; return $false }
    $deadline = (Get-Date).AddSeconds($Seconds)
    do {
        if (Test-FlashHealthy) { return $true }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)
    return $false
}

function Restore-GoodCopies {
    $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
    $backup = Join-Path $bridge "recover-backups\$stamp"
    $restored = @()
    foreach ($name in $modules) {
        $live = Join-Path $bridge "$name.mjs"
        $good = Join-Path $bridge "$name.good.mjs"
        if (-not (Test-Path -LiteralPath $good)) { continue }
        # Same text with different line endings (CRLF vs LF) is the same file;
        # 2026-10-28 event-loop-watch.mjs differed from its good copy only so.
        if ((Test-Path -LiteralPath $live) -and (Get-NormalText $live) -eq (Get-NormalText $good)) { continue }
        if ($DryRun) { Say "  (dry run) would keep $name.mjs in recover-backups\$stamp and put back $name.good.mjs"; $restored += $name; continue }
        New-Item -ItemType Directory -Path $backup -Force | Out-Null
        if (Test-Path -LiteralPath $live) { Copy-Item -LiteralPath $live -Destination (Join-Path $backup "$name.mjs") -Force }
        Copy-Item -LiteralPath $good -Destination $live -Force
        $restored += $name
    }
    if ($restored.Count -gt 0 -and -not $DryRun) { Say "  Kept the replaced files in bridge\recover-backups\$stamp" }
    return $restored
}

Say "Flash recovery started$(if ($DryRun) { ' (dry run: nothing will change)' })."
$status = Get-FlashStatus
if (-not $status) {
    Say "Could not read Flash status; treating Flash as down."
}

if ($status -and $status.busy) {
    Say "Another Flash start or stop is running right now. Waiting up to 60 seconds for it to finish."
    if (-not $DryRun) {
        $deadline = (Get-Date).AddSeconds(60)
        do { Start-Sleep -Seconds 3; $status = Get-FlashStatus } while ($status -and $status.busy -and (Get-Date) -lt $deadline)
    }
}

# Step 1 or 2.
if (Test-FlashHealthy) {
    Say "Step 1: Flash looks up, so it is probably stuck on one reply. Restarting only the slot."
    $code = Invoke-Flash "restart-slot"
    if ($code -ne 0 -and -not $DryRun) { Say "  The slot restart answered $code; going to a full restart." ; $code = Invoke-Flash "on" }
} else {
    Say "Step 1: Flash is off or not answering. Turning it on."
    $code = Invoke-Flash "on"
}
if (Wait-Healthy 45) {
    Say "Done: Flash is healthy. Send your message again in Cursor."
    exit 0
}

# Step 3.
Say "Step 2: Flash is still not healthy. Putting back the last known-good files."
$restored = Restore-GoodCopies
if ($restored.Count -eq 0) {
    Say "  The live files already match the known-good copies."
} else {
    Say "  Put back: $($restored -join ', ')"
}
$code = Invoke-Flash "on"
if (Wait-Healthy 60) {
    Say "Done: Flash is healthy on the known-good files. Send your message again in Cursor."
    exit 0
}

if ($DryRun) {
    Say "Dry run finished. Nothing was changed."
    exit 0
}
$final = Get-FlashStatus
Say "Flash is still not healthy. Status: $($final | ConvertTo-Json -Compress)"
Say "Cursor itself still works: pick a non-Flash model in the model menu to keep going."
exit 1
