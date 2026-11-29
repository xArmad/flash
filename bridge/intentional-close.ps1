# Stays open when Cursor is closed on purpose.
# Shows the wait message, runs the task, opens this folder, then sends one
# prompt into the same chat. Launch this BEFORE the task kills Cursor.
# "Continue after the crash" is a different case. Do not use this script for that.
#
# MUST be started outside Cursor's process tree. enable() uses
# taskkill /F /T /IM Cursor.exe, and /T kills every descendant of Cursor,
# including Start-Process children from this agent shell. Use
# bridge\spawn-outside-cursor.ps1 (Win32_Process.Create) to launch this.
param(
    [Parameter(Mandatory = $true)]
    [string]$Task,
    [Parameter(Mandatory = $true)]
    [string]$Prompt,
    [string]$ProjectRoot = "C:\Users\armad\Documents\reversecursor",
    [string]$ComposerId = "7eec6625-d47a-4142-b2cb-9d66d96973f0"
)

$ErrorActionPreference = "Continue"
$Host.UI.RawUI.WindowTitle = "Cursor was closed on purpose"
Write-Host ""
Write-Host "cursor was closed on purpose, wait until the task is done"
Write-Host ""
Write-Host "Task: $Task"
Write-Host "Chat: $ComposerId"
Write-Host ""

$taskExit = 0
if (-not (Test-Path -LiteralPath $Task)) {
    Write-Host "TASK MISSING: $Task"
    $taskExit = 2
} else {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Task
    $taskExit = $LASTEXITCODE
    if ($null -eq $taskExit) { $taskExit = 0 }
}

Write-Host ""
if ($taskExit -ne 0) {
    Write-Host "Task ended with code $taskExit. Opening Cursor anyway."
    $Prompt = "The intentional-close task ended with code $taskExit. Read bridge\intentional-close-last.txt and continue the bridge. Do not curl port 56374."
} else {
    Write-Host "task is done. Opening Cursor."
}

$note = Join-Path $PSScriptRoot "intentional-close-last.txt"
@(
    "finished=$(Get-Date -Format o)"
    "task=$Task"
    "exit=$taskExit"
    "composer=$ComposerId"
    "prompt=$Prompt"
) | Set-Content -LiteralPath $note -Encoding utf8

$cursor = Join-Path $env:LOCALAPPDATA "Programs\cursor\Cursor.exe"
if (-not (Test-Path -LiteralPath $cursor)) {
    $cursor = "cursor"
}
Start-Process -FilePath $cursor -ArgumentList "`"$ProjectRoot`""

$inbox = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-prompt-inbox-v3.jsonl"
$windows = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-bridge-windows"
$claims = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-prompt-claims"
New-Item -ItemType Directory -Force -Path (Split-Path $inbox) | Out-Null
New-Item -ItemType Directory -Force -Path $claims | Out-Null

# Studio Mirror's extension sets inboxOffset = file size on activate, so it
# only sees lines appended AFTER that. Matching a stale window JSON from a
# dead Cursor PID makes us append too early; the new window then skips the
# line. Require a live pid whose processStartedAt is after we reopened.
$reopenStartedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$deadline = (Get-Date).AddSeconds(120)
$seen = $false
$hitPid = 0
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    if (-not (Test-Path -LiteralPath $windows)) { continue }
    $hit = Get-ChildItem -LiteralPath $windows -Filter *.json -ErrorAction SilentlyContinue | Where-Object {
        $raw = Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue
        if (-not $raw) { return $false }
        if ($raw -notmatch 'reversecursor') { return $false }
        if ($raw -notmatch '"ok"\s*:\s*true') { return $false }
        try {
            $j = $raw | ConvertFrom-Json
        } catch {
            return $false
        }
        if (-not $j.pid) { return $false }
        $alive = Get-Process -Id ([int]$j.pid) -ErrorAction SilentlyContinue
        if (-not $alive) { return $false }
        $started = 0
        if ($null -ne $j.processStartedAt) { $started = [int64]$j.processStartedAt }
        if ($started -gt 0 -and $started -lt $reopenStartedMs) { return $false }
        $true
    } | Select-Object -First 1
    if ($hit) {
        $seen = $true
        try { $hitPid = ([int]((Get-Content -LiteralPath $hit.FullName -Raw | ConvertFrom-Json).pid)) } catch { $hitPid = 0 }
        break
    }
}
if (-not $seen) {
    Write-Host "Live Cursor window for this folder did not check in within 120 seconds."
    Write-Host "The prompt was not sent. It is in $note"
    Write-Host "This window stays open."
    exit $taskExit
}
Write-Host "Live bridge window pid=$hitPid. Writing inbox prompt."
# Give the extension a beat to finish activate (inboxOffset = size) before append.
Start-Sleep -Seconds 2

$id = [guid]::NewGuid().ToString("n")
$row = @{
    id          = $id
    projectRoot = $ProjectRoot
    text        = $Prompt
    autoSubmit  = $true
    composerId  = $ComposerId
    openInNewTab = $false
} | ConvertTo-Json -Compress
Add-Content -LiteralPath $inbox -Value $row -Encoding utf8

$claim = Join-Path $claims "$id.json"
$claimDeadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $claimDeadline) {
    if (Test-Path -LiteralPath $claim) { break }
    Start-Sleep -Seconds 1
}
if (Test-Path -LiteralPath $claim) {
    Write-Host "Prompt sent into the same chat."
} else {
    Write-Host "Cursor is open. The prompt was written, but this window did not see a claim yet."
}
Write-Host "This window stays open so you can read the result."
exit $taskExit
