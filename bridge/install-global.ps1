# Make the Flash goal tooling GLOBAL, so any chat in any workspace can drive a goal.
#
# Idempotent: safe to re-run after moving the repo or reinstalling.
#
# What it sets, all at USER scope so it follows you across projects:
#   1. FLASH_ROOT          - where Flash lives (the /goal command and agents read this)
#   2. PATH += bridge\bin  - so `goal status` works with no repo path
#   3. %LOCALAPPDATA%\Flash\flash-root.txt - a sidecar the launcher reads if the env var
#      is missing (a process started before the env var existed still finds Flash)
#
# It does NOT touch the Cursor hook: that is already registered with an absolute path
# in %USERPROFILE%\.cursor\hooks.json.

[CmdletBinding()]
param(
  [string]$Root = "",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
# $PSScriptRoot is empty in a param() default on Windows PowerShell 5.1, so resolve it
# here. The so$cript sits in <flash>\bridge, so its parent's parent is the checkout root.
if (-not $Root) {
  $here = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
  $Root = Split-Path -Parent $here
}
$root = (Resolve-Path $Root).Path
$goal = Join-Path $root "bridge\goal.mjs"
$bin = Join-Path $root "bridge\bin"
$launcher = Join-Path $bin "goal.cmd"
$sidecarDir = Join-Path $env:LOCALAPPDATA "Flash"
$sidecar = Join-Path $sidecarDir "flash-root.txt"

function Say($m) { Write-Host $m }

if ($Uninstall) {
  [Environment]::SetEnvironmentVariable("FLASH_ROOT", $null, "User")
  $path = [Environment]::GetEnvironmentVariable("PATH", "User")
  $kept = ($path -split ";" | Where-Object { $_ -and $_ -ne $bin }) -join ";"
  [Environment]::SetEnvironmentVariable("PATH", $kept, "User")
  if (Test-Path $sidecar) { Remove-Item $sidecar -Force }
  Say "Removed FLASH_ROOT, the PATH entry, and the sidecar. The goal tooling is no longer global."
  return
}

if (-not (Test-Path $goal)) { throw "No bridge\goal.mjs under $root - pass -Root <flash checkout>" }
if (-not (Test-Path $launcher)) { throw "No bridge\bin\goal.cmd under $root - the launcher must ship with the repo" }

# 1. FLASH_ROOT at user scope.
[Environment]::SetEnvironmentVariable("FLASH_ROOT", $root, "User")
$env:FLASH_ROOT = $root
Say "FLASH_ROOT = $root"

# 2. PATH entry at user scope, added once.
$path = [Environment]::GetEnvironmentVariable("PATH", "User")
$entries = @($path -split ";" | Where-Object { $_ })
if ($entries -contains $bin) {
  Say "PATH already has $bin"
} else {
  # A trailing empty entry is harmless and keeps the existing tail intact.
  $next = (($entries + $bin) -join ";")
  # Windows caps the whole user PATH; refuse loudly rather than silently truncate it.
  if ($next.Length -gt 32767) { throw "The user PATH would be $($next.Length) chars, above the Windows limit. Nothing was changed." }
  [Environment]::SetEnvironmentVariable("PATH", $next, "User")
  Say "PATH += $bin"
}
if (-not (($env:PATH -split ";" ) -contains $bin)) { $env:PATH = "$env:PATH;$bin" }

# 3. The sidecar, so a process that never saw the env var still resolves Flash.
if (-not (Test-Path $sidecarDir)) { New-Item -ItemType Directory -Path $sidecarDir -Force | Out-Null }
Set-Content -Path $sidecar -Value $root -NoNewline -Encoding ASCII
Say "sidecar = $sidecar"

Say ""
Say "Verify from a DIFFERENT directory:"
Say "  cd $env:USERPROFILE"
Say "  goal status"
Say ""
Say "Note: open a NEW terminal/IDE for the PATH change to reach it. Already-running"
Say "chats pick up FLASH_ROOT only on restart; the launcher reads the sidecar regardless."
