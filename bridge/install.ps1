# Flash installer. One line in PowerShell:
#
#   irm https://github.com/xArmad/flash/releases/latest/download/install.ps1 | iex
#
# Installs (or repairs) Flash under %LOCALAPPDATA%\Flash, verifies every file
# against the release manifest, installs the Flash extension into Cursor as a
# junction to the installed bridge\flash-switch (so updates reach it), and
# fetches the cursor-byok engine. Running it again is safe: it only updates.
# Flash then keeps itself current: the extension checks GitHub every 6 hours.
#
# Everything is inside one function that returns (never `exit`): under
# `irm | iex` an exit would close the user's PowerShell window.

function Install-Flash {
    param(
        [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Flash"),
        [string]$Repo = "xArmad/flash",
        [switch]$SkipExtension
    )
    $ErrorActionPreference = "Stop"
    $ProgressPreference = "SilentlyContinue"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    function Say([string]$text) { Write-Host "[flash] $text" }

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Say "Node.js is required (22.5 or newer). Install it with: winget install OpenJS.NodeJS.LTS"
        Say "Then open a new PowerShell window and run this installer again."
        return $false
    }
    $parts = (& node -p "process.versions.node").Trim().Split(".") | ForEach-Object { [int]$_ }
    if ($parts[0] -lt 22 -or ($parts[0] -eq 22 -and $parts[1] -lt 5)) {
        Say "Node.js $($parts -join '.') is too old; Flash needs 22.5 or newer. Run: winget install OpenJS.NodeJS.LTS"
        return $false
    }

    $cursorCli = Get-Command cursor -ErrorAction SilentlyContinue
    if (-not $cursorCli) {
        $guess = Join-Path $env:LOCALAPPDATA "Programs\cursor\resources\app\bin\cursor.cmd"
        if (Test-Path -LiteralPath $guess) { $cursorCli = Get-Item -LiteralPath $guess }
    }
    if (-not $cursorCli -and -not $SkipExtension) {
        Say "Cursor was not found. Install Cursor first: https://cursor.com"
        return $false
    }
    $cursorPath = if ($cursorCli -is [System.Management.Automation.CommandInfo]) { $cursorCli.Source } elseif ($cursorCli) { $cursorCli.FullName } else { "" }

    if (Test-Path -LiteralPath (Join-Path $InstallDir ".git")) {
        Say "$InstallDir is a git checkout; it is updated with git, not by this installer."
        return $false
    }

    $bridge = Join-Path $InstallDir "bridge"
    $updater = Join-Path $bridge "flash-update.mjs"
    if (-not (Test-Path -LiteralPath $updater)) {
        Say "Downloading Flash into $InstallDir"
        $zip = Join-Path $env:TEMP ("flash-" + [guid]::NewGuid().ToString("N") + ".zip")
        Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$Repo/releases/latest/download/flash.zip" -OutFile $zip
        New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
        Expand-Archive -LiteralPath $zip -DestinationPath $InstallDir -Force
        Remove-Item -LiteralPath $zip -Force
        # The zip only seeds the files; the updater below verifies every one.
        Remove-Item -LiteralPath (Join-Path $bridge "flash-release.json") -Force -ErrorAction SilentlyContinue
    }

    Say "Verifying files and fetching the engine"
    $env:FLASH_UPDATE_REPO = $Repo
    $line = & node $updater --apply --no-reload --json | Select-Object -Last 1
    $result = $line | ConvertFrom-Json
    if (-not $result.ok) {
        Say "Update failed: $($result.error)"
        return $false
    }
    Say "Flash $($result.current) files verified"

    $engine = Join-Path $bridge "vendor\cursor-byok\cursor-byok-desktop.exe"
    if (-not (Test-Path -LiteralPath $engine)) {
        Say "The engine was not downloaded; check your connection and run the installer again."
        return $false
    }

    if (-not $SkipExtension) {
        $pkg = Get-Content -Raw -LiteralPath (Join-Path $bridge "flash-switch\package.json") | ConvertFrom-Json
        $extDir = Join-Path $env:USERPROFILE (".cursor\extensions\" + $pkg.publisher + "." + $pkg.name + "-" + $pkg.version)
        $source = Join-Path $bridge "flash-switch"
        $existing = Get-Item -LiteralPath $extDir -Force -ErrorAction SilentlyContinue
        $target = if ($existing -and $existing.LinkType) { [IO.Path]::GetFullPath((@($existing.Target) -join "")).TrimEnd("\") } else { "" }
        if ($target -and $target -eq [IO.Path]::GetFullPath($source).TrimEnd("\")) {
            Say "The Flash extension is already linked"
        } elseif ($target -and (Test-Path -LiteralPath (Join-Path $target "..\..\.git"))) {
            Say "The Flash extension points at a git checkout ($target); leaving it."
        } else {
            Say "Installing the Flash extension into Cursor"
            $vsix = Join-Path $env:TEMP "flash-switch.vsix"
            & node (Join-Path $bridge "pack-extension.mjs") $vsix | Out-Null
            & $cursorPath --install-extension $vsix --force | Out-Null
            Remove-Item -LiteralPath $vsix -Force -ErrorAction SilentlyContinue
            $existing = Get-Item -LiteralPath $extDir -Force -ErrorAction SilentlyContinue
            if ($existing) {
                if ($existing.LinkType) { cmd /c rmdir "$extDir" | Out-Null } else { Remove-Item -LiteralPath $extDir -Recurse -Force }
            }
            cmd /c mklink /J "$extDir" "$source" | Out-Null
            if (-not (Test-Path -LiteralPath (Join-Path $extDir "extension.js"))) {
                Say "Could not link the extension folder $extDir"
                return $false
            }
        }
    }

    Say "Done. Restart Cursor, then click the Flash pill in the status bar to sign in and turn Flash on."
    Say "Updates install by themselves; 'Flash: Check for Updates' in the command palette checks now."
    return $true
}

# `irm | iex` reports InvocationName "." with no script path, exactly like a
# dot-source; only a dot-sourced FILE (a proof loading the function) has a path.
if (-not ($MyInvocation.InvocationName -eq "." -and $PSCommandPath)) {
    $flashArgs = @{}
    if ($env:FLASH_INSTALL_DIR) { $flashArgs.InstallDir = $env:FLASH_INSTALL_DIR }
    if ($env:FLASH_INSTALL_SKIP_EXTENSION) { $flashArgs.SkipExtension = $true }
    [void](Install-Flash @flashArgs)
}
