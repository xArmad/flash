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

    # Node is installed here when it is missing or too old (owner's laptop,
    # 2026-11-29: the first run stopped at "Node.js is required", and after a
    # winget install the same window still could not see node). PATH is
    # re-read from the registry so this window finds it without reopening.
    function Update-PathFromRegistry {
        $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
        $user = [Environment]::GetEnvironmentVariable("Path", "User")
        $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ";"
    }
    function Get-NodeVersion {
        if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $null }
        try { return [version]((& node -p "process.versions.node").Trim()) } catch { return $null }
    }
    $nodeVersion = Get-NodeVersion
    if (-not $nodeVersion -or $nodeVersion -lt [version]"22.5.0") {
        if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
            Say "Flash needs Node.js 22.5 or newer and winget is not available to install it. Install Node from https://nodejs.org, then run this again."
            return $false
        }
        Say "Installing Node.js (Flash needs 22.5 or newer)"
        & winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements | Out-Null
        Update-PathFromRegistry
        $nodeVersion = Get-NodeVersion
        if (-not $nodeVersion -or $nodeVersion -lt [version]"22.5.0") {
            Say "Node.js did not install (winget exit $LASTEXITCODE). Install it from https://nodejs.org, then run this again."
            return $false
        }
        Say "Node.js $nodeVersion installed"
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

    # The engine's local certificate authority: created now (the engine would
    # create it on first start too) and trusted for THIS user, which needs no
    # admin. Without the trust the engine refuses to start its proxy and Flash
    # never becomes ready (owner's laptop, 2026-11-29).
    $caDir = Join-Path $env:USERPROFILE ".cursor-byok-v3\ca"
    $caCert = Join-Path $caDir "ca.crt"
    if (-not (Test-Path -LiteralPath $caCert)) {
        Say "Creating the engine's local certificate"
        $env:REVERSECURSOR_FLASH = "1"
        $p = Start-Process -FilePath $engine -ArgumentList "--autostart" -WindowStyle Hidden -PassThru
        $deadline = (Get-Date).AddSeconds(45)
        while (-not (Test-Path -LiteralPath $caCert) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
        try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
        Remove-Item Env:REVERSECURSOR_FLASH -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $caCert) {
        $thumb = (New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($caCert)).Thumbprint
        $trusted = (Get-ChildItem Cert:\CurrentUser\Root | Where-Object Thumbprint -eq $thumb) -or (Get-ChildItem Cert:\LocalMachine\Root | Where-Object Thumbprint -eq $thumb)
        if (-not $trusted) {
            # Windows shows a confirmation for a new root in the USER store; the
            # machine store takes it silently but needs admin. Elevated (an
            # admin PowerShell, or CI): machine store, no prompt. Otherwise one
            # Yes from the person installing. Never an unbounded wait (fresh-
            # runner run 46330698902 hung on the user-store prompt).
            $elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
            if ($elevated) {
                Say "Trusting Flash's local certificate for this machine"
                & certutil -f -addstore Root $caCert | Out-Null
                $trusted = [bool](Get-ChildItem Cert:\LocalMachine\Root | Where-Object Thumbprint -eq $thumb)
            } elseif ($env:FLASH_INSTALL_UNATTENDED) {
                Say "Unattended and not elevated: the certificate trust needs a person to choose Yes, skipped."
            } else {
                Say "Windows will ask whether to trust 'Cursor BYOK Local CA' (Flash's own local certificate). Choose Yes."
                $job = Start-Job -ScriptBlock { param($c) & certutil -user -f -addstore Root $c | Out-Null } -ArgumentList $caCert
                if (-not (Wait-Job $job -Timeout 300)) { Stop-Job $job }
                Remove-Job $job -Force -ErrorAction SilentlyContinue
                $trusted = [bool](Get-ChildItem Cert:\CurrentUser\Root | Where-Object Thumbprint -eq $thumb)
            }
            if (-not $trusted -and -not $env:FLASH_INSTALL_UNATTENDED) {
                Say "The certificate was not trusted, so Flash cannot route Cursor yet. Run the installer again and choose Yes."
                return $false
            }
        }
    } else {
        Say "The engine did not create its certificate; 'Flash: Report a Problem' in Cursor shows why."
    }

    if (-not $SkipExtension) {
        # §Cursor-update 2026-12-06: the link and the registry row are one
        # repair, owned by flash-extension-link.mjs, so the installer cannot
        # drift from what the self-heal does. The first run still registers the
        # extension through Cursor's own CLI so a fresh machine gets a valid
        # row, then the module links the folder; later runs (and repairs after
        # a Cursor update) take the same path.
        $linkScript = Join-Path $bridge "flash-extension-link.mjs"
        $probe = $null
        if (Test-Path -LiteralPath $linkScript) {
            $probe = & node --no-warnings $linkScript --json 2>$null | Select-Object -Last 1 | ConvertFrom-Json
        }
        if ($probe -and $probe.state -eq "linked") {
            Say "The Flash extension is already linked"
        } else {
            Say "Installing the Flash extension into Cursor"
            & node (Join-Path $bridge "pack-extension.mjs") ($vsix = Join-Path $env:TEMP "flash-switch.vsix") | Out-Null
            & $cursorPath --install-extension $vsix --force | Out-Null
            Remove-Item -LiteralPath $vsix -Force -ErrorAction SilentlyContinue
            $linked = & node --no-warnings $linkScript --apply --json 2>$null | Select-Object -Last 1 | ConvertFrom-Json
            if (-not $linked -or $linked.state -ne "linked") {
                Say "Could not link the extension folder: $($linked.error)"
                return $false
            }
        }
    }

    # Turn Flash on so the first Cursor start is already routed, then check
    # everything that decides whether it works and say what is wrong.
    New-Item -ItemType File -Force -Path (Join-Path $bridge "flash.on") | Out-Null
    # /goal: the menu entry (~/.cursor/commands/goal.md) and the Stop hook that
    # judges each turn (~/.cursor/hooks.json). Nothing installed either on a new
    # machine, so /goal was missing and a goal never got judged there. Both
    # scripts merge, never overwrite, and are safe to run on every install.
    Say "Installing /goal, /judge and /self-review"
    & node --no-warnings (Join-Path $bridge "_install_goal_command.mjs") | Out-Null
    & node --no-warnings (Join-Path $bridge "_install_judge_command.mjs") | Out-Null
    & node --no-warnings (Join-Path $bridge "_install_self_review_command.mjs") | Out-Null
    & node --no-warnings (Join-Path $bridge "_install_goal_user_hooks.mjs") | Out-Null
    Say "Starting Flash"
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $bridge "flash.ps1") on | Out-Null
    Say "Checking the install"
    & node --no-warnings (Join-Path $bridge "flash-doctor.mjs")
    $healthy = ($LASTEXITCODE -eq 0)
    if ($healthy) {
        Say "Done. Restart Cursor (close every window), then click Flash in the status bar to add your accounts."
    } else {
        Say "Flash is installed but something above failed. In Cursor run 'Flash: Report a Problem' to send the report."
    }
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
