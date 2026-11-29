# Owner plan 2026-10-26, hop 1: one running copy of the Flash switch.
#
# The extension host loaded
#   C:\Users\armad\.cursor\extensions\reversecursor.flash-switch-0.0.10
# The source is bridge\flash-switch. This makes the installed directory a
# junction to the source, so an edit in the workspace is an edit of the
# directory the host installed.
#
# It does not reload the window. The module the host already evaluated stays
# the code that is running until Cursor starts again on its own.
#
# Refuses to replace the installed folder when the bytes differ: a difference
# means the running copy is not this tree, and that has to be understood first.

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Join-Path $root "flash-switch"
$installed = Join-Path $env:USERPROFILE ".cursor\extensions\reversecursor.flash-switch-0.0.10"

function Get-FullFolder([string]$value) {
    if (-not $value) { return "" }
    $full = [System.IO.Path]::GetFullPath($value)
    return $full.TrimEnd([char[]]@("\", "/"))
}

$repoFull = Get-FullFolder $repo

if (-not (Test-Path -LiteralPath $repo)) { throw "repo folder missing: $repo" }
if (-not (Test-Path -LiteralPath $installed)) { throw "installed folder missing: $installed" }

$existing = Get-Item -LiteralPath $installed -Force
if ($existing.LinkType) {
    $current = @($existing.Target) -join ";"
    # The same folder spelled another way is still this tree: a trailing
    # separator, a different case, or a parent reached by another route.
    # Comparing the raw strings refused a junction that was already correct.
    if ($existing.LinkType -eq "Junction" -and (Get-FullFolder $current) -eq $repoFull) {
        "already a junction to $repo"
        exit 0
    }
    throw "installed is already a $($existing.LinkType) to $current; refusing"
}

$names = @("extension.js", "control.js", "package.json")
foreach ($name in $names) {
    $repoPath = Join-Path $repo $name
    $installedPath = Join-Path $installed $name
    if (-not (Test-Path -LiteralPath $repoPath)) { throw "source missing $name" }
    if (-not (Test-Path -LiteralPath $installedPath)) { throw "installed missing $name" }
    $a = (Get-FileHash -LiteralPath $repoPath -Algorithm SHA256).Hash
    $b = (Get-FileHash -LiteralPath $installedPath -Algorithm SHA256).Hash
    if ($a -ne $b) {
        throw "bytes differ: $name. The running copy is not this tree. Stop here."
    }
}

$backup = Join-Path $root ("flash-switch-installed-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + [guid]::NewGuid().ToString("N").Substring(0, 6))
Copy-Item -LiteralPath $installed -Destination $backup -Recurse -Force

try {
    Remove-Item -LiteralPath $installed -Recurse -Force
    $out = cmd /c mklink /J "$installed" "$repo" 2>&1
    if (-not (Test-Path -LiteralPath $installed)) { throw "mklink failed: $out" }

    $probeName = "junction-proof-" + [guid]::NewGuid().ToString("N")
    Set-Content -LiteralPath (Join-Path $repo $probeName) -Value "ok" -Encoding ascii
    try {
        $seen = Get-Content -LiteralPath (Join-Path $installed $probeName) -Raw
    } finally {
        Remove-Item -LiteralPath (Join-Path $repo $probeName) -Force -ErrorAction SilentlyContinue
    }
    if ($seen.Trim() -ne "ok") { throw "installed path does not read the repo" }
} catch {
    # A failure between the removal and the link used to leave Cursor with no
    # installed extension at all, because the restore only ran when the link
    # was missing after mklink. Put the backup back first, then report.
    $failure = "$_"
    $now = Get-Item -LiteralPath $installed -Force -ErrorAction SilentlyContinue
    if ($now -and $now.LinkType) {
        # rmdir removes the link only. Remove-Item -Recurse on a junction can
        # reach the files it points at.
        cmd /c rmdir "$installed" | Out-Null
    } elseif ($now) {
        Remove-Item -LiteralPath $installed -Recurse -Force -ErrorAction SilentlyContinue
    }
    Copy-Item -LiteralPath $backup -Destination $installed -Recurse -Force
    throw "$failure (restored from $backup)"
}

$link = Get-Item -LiteralPath $installed -Force
[ordered]@{
    linkType = $link.LinkType
    target = (@($link.Target) -join ";")
    backup = $backup
    probe = $seen.Trim()
} | ConvertTo-Json
