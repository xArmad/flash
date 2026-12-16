# Flash engine. The Cursor extension is the only switch.
#
#   powershell -File flash.ps1 on
#   powershell -File flash.ps1 off
#   powershell -File flash.ps1 status
#   powershell -File flash.ps1 restart-slot
#   powershell -File flash.ps1 ensure
#
# One named mutex serializes ensure, on, off, restart-slot, and the D1
# watchdog. The state file is written only by the lock holder.
#
# Environment overrides exist for the offline harness and for the Work lane:
#   FLASH_MUTEX_NAME, FLASH_SLOT_PORT, FLASH_WORK_SLOT_PORT,
#   FLASH_PROXY_PORT, FLASH_SERVICE_PORT, FLASH_SETTINGS_PATH, FLASH_DB.
# Production uses the defaults.

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("on", "off", "toggle", "status", "ensure", "restart-slot", "restart-supervisor")]
    [string]$Action,
    # §77b 2026-11-08: `restart-slot` refuses (exit 76) while a chat is
    # mid-turn (`/health.busy`); -Force cuts those chats anyway.
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$flag = Join-Path $root "flash.on"
$pidFile = Join-Path $root "flash-supervisor.pid"
$deadHold = Join-Path $root "flash-supervisor-dead.hold"
$pauseMarker = Join-Path $root "flash-engine-pause.json"
$stateFile = Join-Path $root "flash-engine-state.json"
$taskName = "ReverseCursor Flash"
$settingsPath = if ($env:FLASH_SETTINGS_PATH) { $env:FLASH_SETTINGS_PATH } else { Join-Path $env:APPDATA "Cursor\User\settings.json" }
$db = if ($env:FLASH_DB) { $env:FLASH_DB } else { Join-Path $env:USERPROFILE ".cursor-byok-v3\cursor-byok.db" }

# cursor-byok rewrites `network_ports` on every start and this build uses
# 55613, not the old 56374. Read the port it actually chose, or `on` waits 15 s
# on a dead port, exits 77, and the extension deletes flash.on.
function Get-ConfiguredServicePort {
    if (-not (Test-Path -LiteralPath $db)) { return 56374 }
    try {
        # node:sqlite, not python: node is the one runtime Flash already needs.
        $env:FLASH_DB_PATH = $db
        $raw = (& node --no-warnings -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.FLASH_DB_PATH,{readOnly:true});const r=d.prepare('SELECT value_json FROM service_settings WHERE setting_key=?').get('network_ports');console.log(r?JSON.parse(r.value_json).service_port??'':'')" 2>$null | Select-Object -First 1)
        $value = 0
        if ([int]::TryParse(([string]$raw).Trim(), [ref]$value) -and $value -gt 0 -and $value -lt 65536) { return $value }
    } catch { }
    return 56374
}

$slotPort = if ($env:FLASH_SLOT_PORT) { [int]$env:FLASH_SLOT_PORT } else { 8766 }
$workSlotPort = if ($env:FLASH_WORK_SLOT_PORT) { [int]$env:FLASH_WORK_SLOT_PORT } else { 8767 }
$proxyPort = if ($env:FLASH_PROXY_PORT) {
    [int]$env:FLASH_PROXY_PORT
} else {
    # The engine takes 54370 when it is free and a random port otherwise
    # (measured 2026-12-04: the live engine was on 65180 while this default made
    # `status` report proxyPort=false and `ensure` fail on a healthy system).
    # Ask the engine which port it bound; fall back to the old default.
    $live = 0
    try {
        $ports = Invoke-RestMethod -Uri "http://127.0.0.1:$(if ($env:FLASH_SERVICE_PORT) { [int]$env:FLASH_SERVICE_PORT } else { Get-ConfiguredServicePort })/__byok-api__/api/settings/ports" -TimeoutSec 3
        if ($ports.proxy_port -gt 0) { $live = [int]$ports.proxy_port }
    } catch { }
    if ($live -gt 0) { $live } else { 54370 }
}

# The scheduled healer is what restores Flash after a `taskkill /F /IM node.exe`
# or a crash with nobody watching. This script runs at logon, so it re-registers
# the healer if someone disabled or deleted it: a recovery path the agent, a
# person or a cleanup script removes comes back at the next logon.
function Ensure-SelfHealTask {
    try {
        $healScript = Join-Path $PSScriptRoot "flash-selfheal.ps1"
        if (-not (Test-Path -LiteralPath $healScript)) { return }
        # Task Scheduler starting powershell.exe directly flashes a blank console
        # window every run, once a minute, even with -WindowStyle Hidden (the
        # console exists before PowerShell can hide it). wscript.exe is a GUI
        # program, so `flash-selfheal-launch.vbs` starts PowerShell with no
        # window at all. Owner 2026-12-14, a fresh install from GitHub: "this
        # constant terminal that keeps opening and closing". A task registered
        # by an older build still points at powershell.exe and is re-registered.
        $launcher = Join-Path $PSScriptRoot "flash-selfheal-launch.vbs"
        $useLauncher = Test-Path -LiteralPath $launcher
        $task = Get-ScheduledTask -TaskName "FlashSelfHeal" -ErrorAction SilentlyContinue
        $current = if ($task) { [string]$task.Actions[0].Execute } else { "" }
        $windowless = $current -match "wscript\.exe$"
        if ($task -and $task.State -ne "Disabled" -and ($windowless -or -not $useLauncher)) { return }
        $action = if ($useLauncher) {
            New-ScheduledTaskAction -Execute "wscript.exe" -Argument ("`"{0}`"" -f $launcher)
        } else {
            New-ScheduledTaskAction -Execute "powershell.exe" -Argument ("-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"{0}`"" -f $healScript)
        }
        $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
        $logon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -Hidden
        $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName "FlashSelfHeal" -Action $action -Trigger @($trigger, $logon) -Settings $settings -Principal $principal -Force -Description "Restores Flash supervisor/host after any node.exe kill or crash, and points Cursor at the engine port." | Out-Null
        Add-Content -Path (Join-Path $PSScriptRoot "flash-selfheal.log") -Value ("{0} registered the FlashSelfHeal task ({1})" -f (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"), $action.Execute)
    } catch { }
}
Ensure-SelfHealTask
$servicePort = if ($env:FLASH_SERVICE_PORT) { [int]$env:FLASH_SERVICE_PORT } else { Get-ConfiguredServicePort }
$proxyUrl = "http://127.0.0.1:$proxyPort"
$mutexName = if ($env:FLASH_MUTEX_NAME) { $env:FLASH_MUTEX_NAME } else { "Global\ReverseCursorFlashEngine" }

$script:engineMutex = $null
$script:engineLockHeld = $false

function Test-PidAlive([int]$ProcessId) {
    if ($ProcessId -le 0) { return $false }
    return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)
}

function Get-SupervisorPid {
    if (-not (Test-Path -LiteralPath $pidFile)) { return 0 }
    $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    $n = 0
    if (-not [int]::TryParse($raw, [ref]$n)) { return 0 }
    if (Test-PidAlive $n) { return $n }
    return 0
}

function Get-ProcessCommandLine([int]$ProcessId) {
    try {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop
        return [string]$p.CommandLine
    } catch {
        return ""
    }
}

function Test-Port([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $wait = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        if (-not $wait.AsyncWaitHandle.WaitOne(40)) { return $false }
        $client.EndConnect($wait)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Get-PortOwner([int]$Port) {
    $connection = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $connection) { return $null }
    $pidValue = [int]$connection.OwningProcess
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue" -ErrorAction SilentlyContinue
    return [pscustomobject]@{
        Pid = $pidValue
        Name = if ($process) { [string]$process.Name } else { "" }
        CommandLine = if ($process) { [string]$process.CommandLine } else { "" }
    }
}

function Test-OwnedCommandLine([string]$CommandLine) {
    if (-not $CommandLine) { return $false }
    $rootLower = $root.ToLowerInvariant()
    if (-not $CommandLine.ToLowerInvariant().Contains($rootLower)) { return $false }
    return ($CommandLine -like "*flash-supervisor.mjs*" -or $CommandLine -like "*provider-host.mjs*" -or $CommandLine -like "*cursor-byok-desktop*")
}

function Test-Slot {
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$slotPort/health" -TimeoutSec 3
        return ($h.ok -eq $true -and $h.occupant -eq "provider-host")
    } catch {
        return $false
    }
}

function Test-Healthy {
    return ((Get-SupervisorPid) -ne 0) -and (Test-Slot) -and (Test-Port $proxyPort) -and (Test-Port $servicePort) -and (-not (Test-Path -LiteralPath $deadHold))
}

# §77b 2026-11-08: the slot's own account of open turns (`/health.busy`, filled
# from the idle reaper's oracle in live-turn.mjs). Returns $null when the slot
# does not answer or predates the field (unknown), else an array (maybe empty).
# A restart that lands on a non-empty list cuts a reply or a tool wait and that
# chat comes back as a flat replay; the owner's 04:36Z restart did it to a chat
# whose reply was streaming.
# §99c: how long THIS chat has been silent. The global log quiet is kept
# moving by any other chat, so an orphaned Task wait never aged (live 16:25Z:
# bb57397e silent since 15:28 while another chat wrote every 10 s).
function Get-SessionIdleMs([string]$Session) {
    $logPath = Join-Path $root "flash-slot.log"
    if (-not (Test-Path -LiteralPath $logPath)) { return $null }
    try {
        $fs = [System.IO.File]::Open($logPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            $len = $fs.Length
            $start = [Math]::Max(0, $len - 524288)
            $fs.Seek($start, [System.IO.SeekOrigin]::Begin) | Out-Null
            $buf = New-Object byte[] ([int]($len - $start))
            [void]$fs.Read($buf, 0, $buf.Length)
        } finally { $fs.Close() }
        $lines = ([System.Text.Encoding]::UTF8.GetString($buf)) -split "`n"
        $needle = "session=$Session"
        for ($i = $lines.Count - 1; $i -ge 0; $i--) {
            if (-not $lines[$i].Contains($needle)) { continue }
            if ($lines[$i] -match '^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)') {
                return ((Get-Date).ToUniversalTime() - [datetime]::Parse($matches[1]).ToUniversalTime()).TotalMilliseconds
            }
        }
    } catch { }
    return $null
}

function Get-SlotBusy {
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$slotPort/health" -TimeoutSec 3
    } catch {
        return $null
    }
    if (-not $h -or -not ($h.PSObject.Properties.Name -contains "busy")) { return $null }
    # §99b: an orphaned Task wait (only turn-open+cursor-tool) with a slot log
    # quiet for 10 min is a parent waiting on a child that is gone; a running
    # child has its own busy row. Without this the command answered "mid-turn"
    # for 6 h (bb57397e at 15:59Z, its children reaped at 15:59).
    $logPath = Join-Path $root "flash-slot.log"
    $quietMs = if (Test-Path -LiteralPath $logPath) { ((Get-Date).ToUniversalTime() - (Get-Item -LiteralPath $logPath).LastWriteTimeUtc).TotalMilliseconds } else { 0 }
    $list = @()
    foreach ($row in @($h.busy)) {
        if (-not $row) { continue }
        $reasons = @($row.reasons)
        # §98 2026-11-11: a row whose only reason is `turn-open` is a stale
        # flag (no reply socket, no tool wait); a restart cuts no output.
        $bare = ($reasons.Count -gt 0) -and (@($reasons | Where-Object { $_ -ne "turn-open" }).Count -eq 0)
        if ($bare) { continue }
        $onlyTool = ($reasons -contains "cursor-tool") -and (@($reasons | Where-Object { $_ -ne "turn-open" -and $_ -ne "cursor-tool" }).Count -eq 0)
        if ($onlyTool) {
            $rowIdle = Get-SessionIdleMs $row.session
            $idle = if ($null -ne $rowIdle) { [double]$rowIdle } else { [double]$quietMs }
            if ($idle -ge 600000) { continue }
        }
        $list += $row
    }
    return ,$list
}

function Write-MidTurnResult([object[]]$Busy) {
    [ordered]@{
        action = "restart-slot"
        state = "mid-turn"
        port = $slotPort
        busy = @($Busy | ForEach-Object { [ordered]@{ session = $_.session; provider = $_.provider; reasons = @($_.reasons) } })
        hint = "a restart now cuts these chats and they come back as a flat replay; wait, or re-run with -Force"
        at = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Compress -Depth 5
}

function Get-ProxySetting {
    if (-not (Test-Path -LiteralPath $settingsPath)) { return "" }
    try {
        $j = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
        return [string]$j.'http.proxy'
    } catch {
        return ""
    }
}

function Test-ProxySetting {
    return (Get-ProxySetting) -eq $proxyUrl
}

function Set-SilentStart {
    $stamp = Join-Path $root "flash-silent.ok"
    if (Test-Path -LiteralPath $stamp) { return }
    if (-not (Test-Path -LiteralPath $db)) { return }
    $env:FLASH_DB_PATH = $db
    & node --no-warnings -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.FLASH_DB_PATH);const r=d.prepare('SELECT value_json FROM service_settings WHERE setting_key=?').get('desktop_lifecycle');const c=r?JSON.parse(r.value_json):{};c.silent_start=true;if(!('show_dock_icon' in c))c.show_dock_icon=true;d.prepare('INSERT INTO service_settings(setting_key, value_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms').run('desktop_lifecycle',JSON.stringify(c),Date.now());d.close()" 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { New-Item -ItemType File -Path $stamp -Force | Out-Null }
}

function Unregister-LogonTask {
    # The scheduled task and the sign-in Run value were the tray app.
    # They are not created anymore. Touch the registry only when a leftover
    # value is still there, and do not call schtasks on the toggle path.
    $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    $existing = (Get-ItemProperty -Path $runKey -Name $taskName -ErrorAction SilentlyContinue).$taskName
    if ($existing) {
        Remove-ItemProperty -Path $runKey -Name $taskName -ErrorAction SilentlyContinue
    }
}

function Stop-OwnedProcesses {
    $killed = $false
    $rootLower = $root.ToLowerInvariant()
    # §74d: the supervisor is force-killed below, so its shutdown() never runs
    # and never writes the skill-cap watcher's stop file. Write it here, and
    # kill the watcher too: "Flash off takes it down with everything else",
    # but it used to keep re-patching Cursor after Flash was off.
    $stateDir = Join-Path $env:PROGRAMDATA "reversecursor"
    try {
        if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }
        Set-Content -LiteralPath (Join-Path $stateDir "skill-cap-watcher.stop") -Value (Get-Date).ToUniversalTime().ToString("o") -ErrorAction SilentlyContinue
    } catch {}
    $sup = Get-SupervisorPid
    if ($sup -ne 0) {
        Stop-Process -Id $sup -Force -ErrorAction SilentlyContinue
        $killed = $true
    }
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        $_.CommandLine -and
        $_.CommandLine.ToLowerInvariant().Contains($rootLower) -and
        ($_.CommandLine -like "*flash-supervisor.mjs*" -or $_.CommandLine -like "*provider-host.mjs*" -or $_.CommandLine -like "*skill-cap-watcher.mjs*")
    } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        $killed = $true
    }
    Get-CimInstance Win32_Process -Filter "Name = 'cursor-byok-desktop.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($rootLower)
    } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
        $killed = $true
    }
    if ($killed) { Start-Sleep -Milliseconds 250 }
    if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue }
}

function Wait-PortsFree {
    $deadline = (Get-Date).AddSeconds(5)
    do {
        $owners = @()
        foreach ($port in @($slotPort, $workSlotPort, $proxyPort, $servicePort)) {
            $owner = Get-PortOwner $port
            if ($owner) { $owners += $owner }
        }
        if ($owners.Count -eq 0) { return $true }
        $foreign = $owners | Where-Object { -not (Test-OwnedCommandLine $_.CommandLine) }
        if ($foreign.Count -gt 0) {
            $script:lastForeign = $foreign
            return $false
        }
        foreach ($owner in $owners) {
            Stop-Process -Id $owner.Pid -Force -ErrorAction SilentlyContinue
        }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    $script:lastForeign = @()
    foreach ($port in @($slotPort, $workSlotPort, $proxyPort, $servicePort)) {
        $owner = Get-PortOwner $port
        if ($owner) { $script:lastForeign += $owner }
    }
    return ($script:lastForeign.Count -eq 0)
}

function Start-Supervisor {
    # The supervisor outlives this script. Launched with UseShellExecute=$false
    # and no redirection it inherited this script's stdout/stderr handles, so a
    # caller reading our output until EOF never saw it end: on 2026-11-29 the
    # restart-supervisor verb did its work (the new supervisor adopted the
    # engine and slot in under a second) and its caller still waited forever.
    # Start-Process starts it without handing over our std handles.
    $env:NODE_PATH = Join-Path $env:APPDATA "npm\node_modules"
    $p = Start-Process -FilePath "node" -ArgumentList "`"$root\flash-supervisor.mjs`"" -WorkingDirectory $root -WindowStyle Hidden -PassThru
    return $p.Id
}

# What is still missing, in words. Empty when ready. The service port is
# re-read every time: on a new machine the engine creates its store and picks
# a port only after it starts, so a port read before that was a guess and the
# check could never pass ("Flash did not become ready", owner's laptop
# 2026-11-29).
function Get-NotReady {
    if (-not $env:FLASH_SERVICE_PORT) { $script:servicePort = Get-ConfiguredServicePort }
    $missing = @()
    if (-not (Test-Slot)) { $missing += "the provider host (port $slotPort) is not answering" }
    if (-not (Test-Port $proxyPort)) {
        $engineLog = Join-Path $root "engine-stderr.log"
        $why = ""
        if (Test-Path -LiteralPath $engineLog) {
            $why = (Get-Content -LiteralPath $engineLog -Tail 40 -ErrorAction SilentlyContinue | Select-String -Pattern "takeover failed|CA initialization failed|error" | Select-Object -Last 1).Line
        }
        $missing += ("the Cursor proxy (port $proxyPort) is not listening" + $(if ($why) { " - engine said: $($why.Trim())" } else { "" }))
    }
    if (-not (Test-Port $servicePort)) { $missing += "the engine's service port ($servicePort) is not answering" }
    if (-not (Test-ProxySetting)) { $missing += "Cursor's settings.json does not point at the proxy yet" }
    return $missing
}

function Wait-Ready {
    # A first start creates the engine's database and CA; give it a minute.
    $deadline = (Get-Date).AddSeconds($(if ($env:FLASH_READY_SECONDS) { [int]$env:FLASH_READY_SECONDS } else { 60 }))
    do {
        $script:notReady = @(Get-NotReady)
        if ($script:notReady.Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    return $false
}

function Clear-OwnedProxy {
    if (-not (Test-Path -LiteralPath $settingsPath)) { return }
    $j = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    if ([string]$j.'http.proxy' -ne $proxyUrl) { return }
    foreach ($key in @(
            "http.proxy",
            "http.proxyKerberosServicePrincipal",
            "http.proxySupport",
            "cursor.general.disableHttp2",
            "http.experimental.systemCertificatesV2"
        )) {
        if ($j.PSObject.Properties.Name -contains $key) {
            $j.PSObject.Properties.Remove($key)
        }
    }
    $j | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $settingsPath -Encoding utf8
}

function Read-EngineState {
    if (-not (Test-Path -LiteralPath $stateFile)) { return $null }
    try {
        return Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    } catch {
        return $null
    }
}

function Write-EngineState([string]$State, [string]$Reason = "") {
    # Only the mutex holder calls this. The busy path never does.
    $payload = [ordered]@{
        state = $State
        reason = $Reason
        supervisor = (Get-SupervisorPid)
        slot = (Test-Slot)
        proxyPort = (Test-Port $proxyPort)
        servicePort = (Test-Port $servicePort)
        at = (Get-Date).ToUniversalTime().ToString("o")
    }
    $json = $payload | ConvertTo-Json -Compress
    $tmp = "$stateFile.tmp"
    $backup = "$stateFile.bak"
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tmp, $json, $utf8)
    try {
        if (Test-Path -LiteralPath $stateFile) {
            [System.IO.File]::Replace($tmp, $stateFile, $backup, $true)
        } else {
            Move-Item -LiteralPath $tmp -Destination $stateFile -Force
        }
    } catch {
        # A status reader may hold the file for a few milliseconds.
        Start-Sleep -Milliseconds 30
        if (Test-Path -LiteralPath $stateFile) {
            [System.IO.File]::Replace($tmp, $stateFile, $backup, $true)
        } else {
            Move-Item -LiteralPath $tmp -Destination $stateFile -Force
        }
    } finally {
        if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
    }
}

function Lock-Engine([int]$TimeoutMs) {
    $script:engineMutex = New-Object System.Threading.Mutex($false, $mutexName)
    $acquired = $false
    try {
        $acquired = $script:engineMutex.WaitOne($TimeoutMs)
    } catch [System.Threading.AbandonedMutexException] {
        # The previous holder died; the OS released the mutex.
        $acquired = $true
    }
    if (-not $acquired) {
        $script:engineMutex.Dispose()
        $script:engineMutex = $null
        $script:engineLockHeld = $false
        return $false
    }
    $script:engineLockHeld = $true
    return $true
}

function Unlock-Engine {
    if ($script:engineLockHeld -and $script:engineMutex) {
        try { $script:engineMutex.ReleaseMutex() } catch {}
        try { $script:engineMutex.Dispose() } catch {}
    }
    $script:engineMutex = $null
    $script:engineLockHeld = $false
}

function Write-BusyResult([string]$Action) {
    [ordered]@{
        action = $Action
        state = "busy"
        reason = "another engine operation holds the mutex"
        at = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Compress
}

function Write-EnsureResult([string]$State, [string]$Reason = "") {
    [ordered]@{
        action = "ensure"
        state = $State
        reason = $Reason
        supervisor = (Get-SupervisorPid)
        slot = (Test-Slot)
        proxyPort = (Test-Port $proxyPort)
        servicePort = (Test-Port $servicePort)
        at = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Compress
}

# §67d: the skill-description-cap watcher is run by the Flash supervisor.
# One place to see whether the patch is on, the watcher is alive, and why
# it last refused.
function Get-SkillCapStatus {
    $stateDir = Join-Path $env:PROGRAMDATA "reversecursor"
    # The running Cursor build: Cursor 3.33.34 updated itself into
    # Programs\cursor\_\ and runs from there; Programs\cursor\resources kept
    # the old build (2026-12-16). Same rule as cursor-patch-lib.mjs cursorAppRoot.
    $base = Join-Path $env:LOCALAPPDATA "Programs\cursor"
    $app = Join-Path $base "resources\app"
    $best = $null
    foreach ($candidate in @((Join-Path $base "_\resources\app"), (Join-Path $base "resources\app"))) {
        $pkg = Join-Path $candidate "package.json"
        if (-not (Test-Path -LiteralPath $pkg)) { continue }
        try { $v = [version]((Get-Content -LiteralPath $pkg -Raw | ConvertFrom-Json).version) } catch { continue }
        if ($null -eq $best -or $v -gt $best) { $best = $v; $app = $candidate }
    }
    $target = Join-Path $app "extensions\cursor-agent-exec\dist\main.js"
    $patchOn = $false
    if (Test-Path -LiteralPath $target) {
        # By shape, not one build's minified name (3.30.8: Nv, 3.33.34: Hx).
        $patchOn = [bool](Select-String -LiteralPath $target -Pattern 'function\s*[A-Za-z_$][\w$]*\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*return\s*\(\s*0\s*,\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*\s*\)\s*\(\s*\1\s*,\s*9e15\s*\)' -Quiet)
    }
    $watcherPid = 0
    $pidPath = Join-Path $stateDir "skill-cap-watcher.pid"
    if (Test-Path -LiteralPath $pidPath) { try { $watcherPid = [int]((Get-Content -LiteralPath $pidPath -Raw).Trim()) } catch {} }
    $reason = $null
    $reasonPath = Join-Path $stateDir "skill-cap-watcher.reason.json"
    if (Test-Path -LiteralPath $reasonPath) { try { $reason = (Get-Content -LiteralPath $reasonPath -Raw | ConvertFrom-Json).error } catch {} }
    [ordered]@{
        patchOn = $patchOn
        watcherPid = $watcherPid
        watcherAlive = ($watcherPid -gt 0 -and (Test-PidAlive $watcherPid))
        reason = $reason
    }
}

function Get-Status {
    $engineState = Read-EngineState
    $busy = $false
    if (Lock-Engine 0) {
        Unlock-Engine
    } else {
        $busy = $true
    }
    [ordered]@{
        switch = $(if (Test-Path -LiteralPath $flag) { "on" } else { "off" })
        supervisor = (Get-SupervisorPid)
        proxyPort = (Test-Port $proxyPort)
        servicePort = (Test-Port $servicePort)
        slot = (Test-Slot)
        cursorProxy = (Get-ProxySetting)
        logonTask = [bool](Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name $taskName -ErrorAction SilentlyContinue).$taskName
        cursorRunning = [bool](Get-Process -Name Cursor -ErrorAction SilentlyContinue | Select-Object -First 1)
        engineState = $engineState
        busy = $busy
        deadHold = (Test-Path -LiteralPath $deadHold)
        paused = (Test-Path -LiteralPath $pauseMarker)
        skillCap = (Get-SkillCapStatus)
    }
}

switch ($Action) {
    "status" {
        Get-Status | ConvertTo-Json -Depth 6 -Compress
        exit 0
    }
    "ensure" {
        if (-not (Lock-Engine 0)) {
            Write-BusyResult "ensure"
            exit 75
        }
        $state = ""
        $code = 0
        try {
            if (-not (Test-Path -LiteralPath $flag)) {
                $state = "off"
                Write-EngineState $state
            } elseif (Test-Path -LiteralPath $deadHold) {
                $state = "deadHold"
                Write-EngineState $state
                $code = 76
            } elseif ((Get-SupervisorPid) -ne 0 -and (Test-Slot) -and (Test-Port $proxyPort) -and (Test-Port $servicePort)) {
                $state = "healthy"
                Write-EngineState $state
            } else {
                Set-SilentStart
                Start-Supervisor | Out-Null
                if (Wait-Ready) {
                    $state = "started"
                    Write-EngineState $state
                } else {
                    $state = "failed"
                    Write-EngineState $state ("not ready: " + ($script:notReady -join "; "))
                    $code = 77
                }
            }
        } finally {
            Unlock-Engine
        }
        Write-EnsureResult $state
        exit $code
    }
    "on" {
        if (-not (Lock-Engine 120000)) {
            Write-BusyResult "on"
            exit 75
        }
        $ready = $false
        $failed = ""
        $cursorBefore = @(Get-Process -Name Cursor -ErrorAction SilentlyContinue).Count
        try {
            New-Item -ItemType File -Path $flag -Force | Out-Null
            if (Test-Healthy) {
                Write-EngineState "healthy"
                $ready = $true
            } else {
                Stop-OwnedProcesses
                if ($env:FLASH_TEST_CLEANUP_MS) {
                    Start-Sleep -Milliseconds ([int]$env:FLASH_TEST_CLEANUP_MS)
                }
                if (-not (Wait-PortsFree)) {
                    $failed = "ports are held by a foreign process: " + (($script:lastForeign | ForEach-Object { "$($_.Pid):$($_.Name)" }) -join ",")
                } else {
                    Set-SilentStart
                    Unregister-LogonTask
                    Start-Supervisor | Out-Null
                    $ready = Wait-Ready
                    if ($ready) {
                        Write-EngineState "on"
                        if ($env:FLASH_TEST_BEFORE_HOLD_MS) {
                            Start-Sleep -Milliseconds ([int]$env:FLASH_TEST_BEFORE_HOLD_MS)
                        }
                        if (Test-Path -LiteralPath $deadHold) { Remove-Item -LiteralPath $deadHold -Force -ErrorAction SilentlyContinue }
                        if (Test-Path -LiteralPath $pauseMarker) { Remove-Item -LiteralPath $pauseMarker -Force -ErrorAction SilentlyContinue }
                    } else {
                        $failed = "not ready: " + ($script:notReady -join "; ")
                        Write-EngineState "failed" $failed
                    }
                }
                if (-not $ready -and -not $failed) { Write-EngineState "failed" }
                if ($failed) { Write-EngineState "failed" $failed }
            }
        } finally {
            Unlock-Engine
        }
        $cursorAfter = @(Get-Process -Name Cursor -ErrorAction SilentlyContinue).Count
        if ($cursorBefore -gt 0 -and $cursorAfter -eq 0) { throw "Cursor was closed; the switch must not do that" }
        if (-not $ready) {
            if ($failed) { Write-Output $failed }
            exit 77
        }
        exit 0
    }
    "restart-slot" {
        # §58d 2026-11-01: previously this bailed when the slot's parent
        # was not the current supervisor. That check turned into a crash-loop
        # amplifier: §56b detached slots are reparented away from the live
        # supervisor (orphaned to an older sup pid or to session root), so
        # the owner's restart silently did nothing while the supervisor kept
        # respawning children that collided on :8766 and died in <2s.
        #
        # New policy: kill the LISTENER on $slotPort as long as it's a node
        # process whose command line contains `the old slot (removed)`. This is strict
        # enough to avoid killing an unrelated port owner, but no longer
        # depends on parent lineage so an orphaned slot is reclaimable.
        if (-not (Lock-Engine 0)) {
            Write-BusyResult "restart-slot"
            exit 75
        }
        $code = 0
        try {
            # §77b: ask the slot first, inside the lock and right before the kill,
            # so the gap between "no chat is mid-turn" and the kill is one local
            # HTTP round trip (the reload script's own check was 0.7 s earlier,
            # one PowerShell start away). Unknown (no answer, old slot) proceeds
            # as before; -Force proceeds whatever the list says.
            $busy = if ($Force) { $null } else { Get-SlotBusy }
            if ($null -ne $busy -and @($busy).Count -gt 0) {
                Write-MidTurnResult $busy
                $code = 76
            }
            $line = if ($code -eq 0) { netstat -ano | Select-String ":$slotPort\s+.*LISTENING\s+(\d+)" | Select-Object -First 1 } else { $null }
            if ($code -ne 0) {
                # refused above
            } elseif ($line) {
                $slotPid = [int]$line.Matches[0].Groups[1].Value
                $cmd = Get-ProcessCommandLine $slotPid
                $proc = Get-Process -Id $slotPid -ErrorAction SilentlyContinue
                $isSlot = $false
                if ($proc -and $proc.ProcessName -eq "node" -and $cmd -match "provider-host\.mjs") {
                    $isSlot = $true
                }
                if ($isSlot) {
                    Stop-Process -Id $slotPid -Force
                } else {
                    # Port holder is not our provider host — refuse to kill.
                    [ordered]@{ action = "restart-slot"; state = "not-slot"; port = $slotPort; pid = $slotPid; at = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json -Compress
                    $code = 1
                }
            } else {
                # §74d: nothing was listening, so nothing was restarted. This
                # used to exit 0, and callers logged a no-op as a restart.
                $code = 3
            }
        } finally {
            Unlock-Engine
        }
        exit $code
    }
    "restart-supervisor" {
        # §51 2026-10-31: supervisor-only restart. Kills just the supervisor
        # process; the cursor-byok-desktop engine survives on :54370 because
        # Stop-Process -Force uses TerminateProcess which does NOT cascade.
        # The new supervisor adopts the live engine via tryAdoptEngine() in
        # flash-supervisor.mjs, shrinking the restart gap from ~15s to ~4s.
        # Slot still cycles (it uses pipe stdio to supervisor so dies via
        # EPIPE on supervisor exit; §52 would add file-based stdio).
        if (-not (Lock-Engine 5000)) {
            Write-BusyResult "restart-supervisor"
            exit 75
        }
        $code = 0
        try {
            $sup = Get-SupervisorPid
            if ($sup -eq 0) { $code = 1 }
            else {
                $engineBefore = Get-PortOwner 54370
                $engineBeforePid = if ($engineBefore) { $engineBefore.Pid } else { 0 }
                Stop-Process -Id $sup -Force -ErrorAction SilentlyContinue
                # Wait for supervisor to actually be gone.
                $deadline = (Get-Date).AddSeconds(5)
                while ((Get-Date) -lt $deadline -and (Test-PidAlive $sup)) {
                    Start-Sleep -Milliseconds 100
                }
                if (Test-Path -LiteralPath $pidFile) {
                    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
                }
                # Give the slot (child of old supervisor) a moment to drop
                # its listening socket on 8766 so the new slot can bind.
                $slotDeadline = (Get-Date).AddSeconds(3)
                while ((Get-Date) -lt $slotDeadline) {
                    $owner = Get-PortOwner $slotPort
                    if (-not $owner) { break }
                    Start-Sleep -Milliseconds 100
                }
                Start-Supervisor
                if (-not (Wait-Ready 15)) { $code = 2 }
                else {
                    # Verify §51 adoption actually fired: engine pid must be
                    # unchanged. If a new engine spawned, the restart gap
                    # wasn't closed (either §51 broke or the engine died
                    # on its own during the window).
                    $engineAfter = Get-PortOwner 54370
                    $engineAfterPid = if ($engineAfter) { $engineAfter.Pid } else { 0 }
                    $status = Get-Status
                    $status | Add-Member -NotePropertyName engineBeforePid -NotePropertyValue $engineBeforePid -Force
                    $status | Add-Member -NotePropertyName engineAfterPid -NotePropertyValue $engineAfterPid -Force
                    $status | Add-Member -NotePropertyName engineAdopted -NotePropertyValue ($engineBeforePid -ne 0 -and $engineBeforePid -eq $engineAfterPid) -Force
                    $status | ConvertTo-Json -Depth 6 -Compress
                }
            }
        } finally {
            Unlock-Engine
        }
        exit $code
    }
    "toggle" {
        if (Test-Path -LiteralPath $flag) { & $PSCommandPath off } else { & $PSCommandPath on }
        exit $LASTEXITCODE
    }
    "off" {
        if (-not (Lock-Engine 5000)) {
            Write-BusyResult "off"
            exit 75
        }
        $cursorBefore = @(Get-Process -Name Cursor -ErrorAction SilentlyContinue).Count
        try {
            # Explicit off wins: the flag goes first, the final state last.
            Unregister-LogonTask
            if (Test-Path -LiteralPath $flag) { Remove-Item -LiteralPath $flag -Force }
            Stop-OwnedProcesses
            Clear-OwnedProxy
            if (Test-Path -LiteralPath $deadHold) { Remove-Item -LiteralPath $deadHold -Force -ErrorAction SilentlyContinue }
            if (Test-Path -LiteralPath $pauseMarker) { Remove-Item -LiteralPath $pauseMarker -Force -ErrorAction SilentlyContinue }
            Write-EngineState "off"
        } finally {
            Unlock-Engine
        }
        $cursorAfter = @(Get-Process -Name Cursor -ErrorAction SilentlyContinue).Count
        $status = Get-Status
        $status.cursorBefore = $cursorBefore
        $status.cursorAfter = $cursorAfter
        $status | ConvertTo-Json -Depth 6 -Compress
        if ($cursorBefore -gt 0 -and $cursorAfter -eq 0) { throw "Cursor was closed; the switch must not do that" }
        exit 0
    }
}
